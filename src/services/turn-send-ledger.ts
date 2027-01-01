import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { atomicCreateFileSync, atomicWriteFileSync } from '../utils/atomic-write.js';
import { FileLockTimeoutError, acquireFileLockSync, withFileLock, withFileLockSync } from '../utils/file-lock.js';
import { logger } from '../utils/logger.js';
import { PROVIDER_TTL_MS } from '../workflows/shared/provider-reconciler.js';
import { buildBridgeSendMarkerContent } from './bridge-fallback-gate.js';
import {
  buildProviderLineageKey,
  lineageKeyForRenderedContent,
  SqliteProviderUuidRegistry,
  type ProviderUuidRegistryStore,
} from './provider-uuid-registry.js';
import type { TurnRequestIdentityInput } from '../core/turn-request-identity.js';
import type {
  BridgeReplyMarkerSnapshot,
  RecordBridgeReplyMarkerInput,
} from './bridge-reply-marker.js';
import { ProtectedResultStore } from './protected-result-store.js';
import { parseScheduledTurnId } from '../core/scheduled-turn-id.js';

export type TurnSendLedgerMarker = BridgeReplyMarkerSnapshot;
export type TurnSendLedgerMarkerInput = Omit<RecordBridgeReplyMarkerInput,
  'dataDir' | 'sessionId' | 'turnId' | 'messageId' | 'sentAtMs'>;
/** Evaluated only after provider dispatch succeeds, when deferred topics and
 * canonical voice/card destinations have their actual values. */
export type TurnSendLedgerMarkerSource = TurnSendLedgerMarkerInput | (() => TurnSendLedgerMarkerInput);

function snapshotTurnSendLedgerMarker(marker: TurnSendLedgerMarkerInput): TurnSendLedgerMarker {
  const { content, ...metadata } = marker;
  return { ...metadata, ...buildBridgeSendMarkerContent(content) };
}

export type TurnSendKind = 'progress' | 'final' | 'auxiliary';

export class FinalPublicationUnknownError extends Error {
  constructor() { super('final_publication_ambiguous: an earlier attempt has no delivery receipt'); }
}

export interface TurnSendLedgerKey {
  larkAppId: string;
  sessionId: string;
  turnId: string;
  dispatchAttempt?: number;
}

// Old snapshots have no msgType and always contain interactive cards.
interface StandaloneCard { content: string; uuid: string; msgType?: 'text' | 'post' }
export interface TurnSendDispatchContext {
  reusedPublication: boolean;
  standaloneCard?: StandaloneCard;
  /** Synchronous, under the same execution lock as dispatch. */
  checkpointCard(card: StandaloneCard): void;
  checkRetryWindow(): void;
}

export interface TurnSendLedgerRecord extends TurnSendLedgerKey {
  version: 1;
  /** A provider call may have committed before its response/receipt was saved.
   * Shared by explicit sends and the opted-in ordinary bridge publisher. */
  publication?: { fingerprint: string; providerUuid: string; startedAtMs: number; scheduleResultEventAtMs?: number; standaloneCard?: StandaloneCard };
  /** Definite no-side-effect rejection of one scheduled per-target publication.
   * Unlike the aggregate failure sidecar, this survives beside older completed
   * content keys and orders exactly against their deliveredAtMs event times. */
  scheduleResultRejected?: { rejectedAtMs: number };
  nonIdempotentSequence?: {
    fingerprint: string;
    target: string;
    stepCount: number;
    completedSteps: number;
    inFlightStep?: number;
    /** Provider dispatch start of the first chunk, preserved across replay. */
    sentAtMs?: number;
  };
  final?: {
    fingerprint: string;
    messageId: string;
    deliveredAtMs: number;
    /** When a durable card receipt rebuilt this pruned row. Retention starts at
     * this revalidation time, not at the original delivery time. */
    restoredAtMs?: number;
    /** Exact pre-dispatch send timestamp used for structured reply event_key
     *  deduplication and for restoring bridge-marker windows after replay. */
    sentAtMs?: number;
    /** Present only for internally derived replay-only timestamps. Explicitly
     *  injected values (including master-era records without this marker) stay
     *  visible in TurnSendLedgerResult. */
    sentAtMsDerived?: true;
    /** Original bridge marker metadata, allowing catch-up to restore the exact
     *  final instead of borrowing the next command's kind/content/routing. */
    marker?: TurnSendLedgerMarker;
    /** Absorbed mid-turn follow-up turn IDs that this final structurally
     *  settled, persisted atomically so crash recovery in the catch-up loop
     *  settles them instead of promoting them as fresh execution turns. */
    settledAbsorbedTurnIds?: string[];
    /** Set when send-level flags (`--reply-to`, `--quote`, routing override, or
     *  excluded send kind) forbade settling absorbed follow-ups on this final. */
    absorbedSettlementIneligible?: true;
  };
}

export interface TurnSendLedgerResult {
  messageId: string;
  replayed: boolean;
  sentAtMs?: number;
  /** True when the replay matched a pre-identity-extension fingerprint
   *  (`legacyRenderedContent`) rather than the current request identity. Such
   *  records predate the plugin-attribution identity dimension and carry no
   *  provenance binding; callers must not claim a new owner from the retry. */
  matchedLegacy?: boolean;
}

export interface NonIdempotentStepEffects {
  /** Persist the unknown-delivery checkpoint immediately before a provider request. */
  providerRequestStarted(): void;
  /** Clear that checkpoint only after a provider response proves rejection. */
  providerRequestNotDelivered(): void;
}

export type TurnSendLedgerInspection = Pick<TurnSendLedgerKey, 'larkAppId' | 'sessionId' | 'turnId'> & (
  | {
      state: 'completed';
      messageId: string;
      deliveredAtMs: number;
    }
  | {
      state: 'rejected';
      rejectedAtMs: number;
    }
  | {
      state: 'incomplete' | 'in_flight';
      target: string;
      stepCount: number;
      completedSteps: number;
      /** Human-facing one-based step number. */
      inFlightStep?: number;
    }
);

export const TURN_SEND_LEDGER_COMPLETED_RETENTION_MS = 30 * 24 * 60 * 60_000;
const TURN_SEND_LEDGER_PRUNE_INTERVAL_MS = 24 * 60 * 60_000;
const TURN_SEND_LEDGER_PRUNE_MARKER = '.completed-prune';
const TURN_SEND_LEDGER_RECORD_RE = /^[a-f0-9]{32}\.json$/;
const SCHEDULE_RESULT_RESERVATION_RE = /^\.schedule-result-event-[a-f0-9]{32}\.json$/;
// Session ids become a directory name. The leading alphanumeric rules out `.`,
// `..` and the dot-prefixed prune marker/lock files at the ledger root.
const TURN_SEND_LEDGER_SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Per-session record directory. Records live under
 * `turn-send-ledger/<sessionId>/` so a write-sandboxed CLI can be granted its
 * OWN session's directory only (see fs-policy): the shared root would let one
 * session forge or delete another session's final fence.
 */
export function turnSendLedgerSessionDir(dataDir: string, sessionId: string): string {
  if (!TURN_SEND_LEDGER_SESSION_RE.test(sessionId)) throw new Error('Invalid turn-send ledger session id');
  return join(dataDir, 'turn-send-ledger', sessionId);
}

/**
 * Cross-process final-answer fence for every primary `botmux send` path.
 *
 * Reply-card state remains responsible for card rendering and PATCH reuse. This
 * The caller supplies a canonical identity covering payload, route, mentions,
 * and attachments. Once a turn has published a final answer, no other primary
 * route or recipient can mint a second one.
 */
function normalizeSentAtMs(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  const truncated = Math.trunc(value);
  return isOrderableMs(truncated) ? truncated : undefined;
}

/**
 * A persisted millisecond clock that is a positive safe integer and leaves
 * room for `+1` (event ordering computes `max(now, previous + 1, observed + 1)`).
 * Values at `Number.MAX_SAFE_INTEGER` cannot produce a safe successor and are
 * corrupt rather than real timestamps (wall clock is ~1.8e12).
 */
function isOrderableMs(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value > 0
    && value < Number.MAX_SAFE_INTEGER;
}

export class TurnSendLedger {
  readonly directory: string;
  private readonly dataDir: string;
  private readonly injectedRegistry?: ProviderUuidRegistryStore;
  private lazyRegistry?: ProviderUuidRegistryStore;

  constructor(
    dataDir: string,
    options: { providerUuidRegistry?: ProviderUuidRegistryStore } = {},
  ) {
    this.dataDir = dataDir;
    this.directory = join(dataDir, 'turn-send-ledger');
    this.injectedRegistry = options.providerUuidRegistry;
  }

  /**
   * Durable provider-UUID lineage registry (Option B). Production ledgers
   * lazily open the SQLite file next to the ledger root so every CLI/daemon
   * process sharing the data dir shares lineage bindings; tests inject an
   * in-memory registry.
   */
  private providerUuidRegistry(): ProviderUuidRegistryStore {
    if (this.injectedRegistry) return this.injectedRegistry;
    if (!this.lazyRegistry) {
      this.lazyRegistry = SqliteProviderUuidRegistry.open(join(this.dataDir, 'provider-uuid-registry.sqlite'));
    }
    return this.lazyRegistry;
  }

  /**
   * Release the lazily-opened registry connection. Injected registries are
   * owned by the caller (tests); the per-ledger SQLite handle is closed here
   * so long-lived daemon paths that construct a fresh ledger per delivery do
   * not leak WAL/SHM fds. One-shot CLI processes rely on process exit.
   */
  close(): void {
    if (this.lazyRegistry) {
      try { this.lazyRegistry.close?.(); } catch { /* best effort */ }
      this.lazyRegistry = undefined;
    }
  }

  id(key: TurnSendLedgerKey): string {
    return createHash('sha256').update(JSON.stringify([
      key.larkAppId,
      key.sessionId,
      key.turnId,
    ])).digest('hex').slice(0, 32);
  }

  sessionDirectory(sessionId: string): string {
    if (!TURN_SEND_LEDGER_SESSION_RE.test(sessionId)) throw new Error('Invalid turn-send ledger session id');
    return join(this.directory, sessionId);
  }

  recordPath(key: TurnSendLedgerKey): string {
    return join(this.sessionDirectory(key.sessionId), `${this.id(key)}.json`);
  }

  /** Scheduled-send failure observation for this turn. It is pruned with the
   * record: once the receipt is gone, a leftover failure would read as current. */
  scheduleFailurePath(key: TurnSendLedgerKey): string {
    return join(this.sessionDirectory(key.sessionId), `.schedule-failure-${this.id(key)}.json`);
  }

  /** Host marks the exact admitted turn before its CLI can publish. This lets
   * matching CLI builds fence explicit finals even if launcher env is scrubbed. */
  enableHandoffFence(key: TurnSendLedgerKey, originalImReply = false): void {
    this.ensureSessionDirectory(key);
    const path = this.handoffFencePath(key);
    if (originalImReply) {
      // Strong authority first (old downgrade writers cannot remove it), then
      // the legacy content for older readers. Both are atomic idempotent writes.
      atomicWriteFileSync(this.originalImReplyFencePath(key), 'v1-im\n',
        { mode: 0o600, durable: true, followTargetSymlink: false });
      atomicWriteFileSync(path, 'v1-im\n',
        { mode: 0o600, durable: true, followTargetSymlink: false });
      return;
    }
    // An existing v1-im legacy marker or strong sidecar is authoritative; never
    // create a contradictory v1 main file beside it or downgrade content.
    if (this.requiresOriginalImReply(key)) return;
    // Downgrade-safe create: publish v1 only when no marker exists. The
    // create-only hard link is kernel-enforced, so concurrent callers never
    // overwrite an existing marker without a blocking cross-process lock
    // (which would stall this daemon/worker event loop for its max wait).
    const created = atomicCreateFileSync(path, 'v1\n',
      { mode: 0o600, durable: true });
    if (!created) {
      // An existing v1 marker is preserved; validate it fails closed on a
      // symlink or non-regular file.
      this.handoffFenced(key);
    }
  }

  /** Sample receipts at a publication boundary. A live sender keeps the turn:
   * never wait on its I/O or block the daemon while it holds the write lock. */
  tryWithReceiptLock<T>(key: TurnSendLedgerKey, read: () => T): T | undefined {
    this.ensureSessionDirectory(key);
    try { return withFileLockSync(this.recordPath(key), read, { maxWaitMs: 0 }); }
    catch (error) {
      if (error instanceof FileLockTimeoutError) return undefined;
      throw error;
    }
  }

  /** Serialize a multi-record publication group under a synthetic key. The
   * inner execute still takes its own per-content receipt lock. */
  async withReceiptLock<T>(key: TurnSendLedgerKey, write: () => Promise<T>): Promise<T> {
    this.ensureSessionDirectory(key);
    return withFileLock(this.recordPath(key), write, { maxWaitMs: 60_000 });
  }

  /** Enter an uncontended publication without an async fsp.open round-trip.
   * The lease remains held across provider dispatch exactly as withFileLock;
   * contention falls back to the existing asynchronous stale-break/wait path. */
  private async withExecutionLock<T>(key: TurnSendLedgerKey, write: () => Promise<T>): Promise<T> {
    let lease: ReturnType<typeof acquireFileLockSync> | undefined;
    try {
      lease = acquireFileLockSync(this.recordPath(key), { maxWaitMs: 0 });
    } catch (error) {
      if (!(error instanceof FileLockTimeoutError)) throw error;
    }
    if (!lease) return withFileLock(this.recordPath(key), write, { maxWaitMs: 60_000 });
    try { return await write(); }
    finally { lease.release(); }
  }

  private scheduleResultEventReservationPath(key: TurnSendLedgerKey): string {
    return join(this.sessionDirectory(key.sessionId), `.schedule-result-event-${this.id(key)}.json`);
  }

  private scheduleResultReservationPathForRecord(record: TurnSendLedgerRecord): string | undefined {
    if (!record.turnId.startsWith('schedule-result:')) return undefined;
    const separator = record.turnId.lastIndexOf(':');
    if (separator <= 'schedule-result:'.length) return undefined;
    const targetPrefix = record.turnId.slice(0, separator);
    return this.scheduleResultEventReservationPath({
      larkAppId: record.larkAppId,
      sessionId: record.sessionId,
      turnId: `${targetPrefix}:serialization`,
    });
  }

  private scheduleResultReservationPaths(): string[] {
    const paths: string[] = [];
    let entries: string[];
    try { entries = readdirSync(this.directory).sort(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return paths;
      throw error;
    }
    for (const name of entries) {
      if (!TURN_SEND_LEDGER_SESSION_RE.test(name)) continue;
      const sessionDirectory = join(this.directory, name);
      let stat;
      try { stat = lstatSync(sessionDirectory); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      let files: string[];
      try { files = readdirSync(sessionDirectory); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      for (const file of files
        .filter(entry => SCHEDULE_RESULT_RESERVATION_RE.test(entry)).sort()) {
        paths.push(join(sessionDirectory, file));
      }
    }
    return paths;
  }

  /** Record files that may belong to one session: its session directory plus
   *  the legacy flat root. Concurrent directory/file removal is tolerated. */
  private recordPathsForSession(sessionId: string): string[] {
    const paths: string[] = [];
    const sessionDirectory = this.sessionDirectory(sessionId);
    for (const directory of [this.directory, sessionDirectory]) {
      let stat;
      try { stat = lstatSync(directory); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error('Unsafe turn-send ledger directory');
      }
      let files: string[];
      try { files = readdirSync(directory); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      for (const file of files.filter(entry => TURN_SEND_LEDGER_RECORD_RE.test(entry)).sort()) {
        paths.push(join(directory, file));
      }
    }
    return paths;
  }

  /** Reserve a durable per-target event order in a short critical section. This
   * lock is deliberately separate from the publication lock held during provider
   * I/O, so a local no-send outcome can be ordered without waiting for that I/O. */
  async reserveScheduleResultEventAtMs(key: TurnSendLedgerKey): Promise<number> {
    if (!key.turnId.endsWith(':serialization')) throw new Error('Invalid scheduled-result event reservation key');
    this.ensureSessionDirectory(key);
    const path = this.scheduleResultEventReservationPath(key);
    return withFileLock(path, async () => {
      let reserved = 0;
      let stat;
      try { stat = lstatSync(path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (stat) {
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe scheduled-result event reservation');
        const value = JSON.parse(readFileSync(path, 'utf8')) as unknown;
        if (
          !value || typeof value !== 'object' || Array.isArray(value)
          || (value as { version?: unknown }).version !== 1
          || !isOrderableMs((value as { lastEventMs?: unknown }).lastEventMs)
        ) {
          throw new Error('Invalid scheduled-result event reservation');
        }
        reserved = (value as { lastEventMs: number }).lastEventMs;
      }
      let observed = 0;
      const observeTimestamp = (candidate: number | undefined): void => {
        const normalized = normalizeSentAtMs(candidate);
        if (normalized !== undefined) observed = Math.max(observed, normalized);
      };
      const prefix = key.turnId.slice(0, -':serialization'.length);
      for (const recordPath of this.recordPathsForSession(key.sessionId)) {
        const record = this.readPathIfPresent(recordPath);
        if (!record) continue;
        if (record.larkAppId !== key.larkAppId || record.sessionId !== key.sessionId) continue;
        if (!record.turnId.startsWith(`${prefix}:`)) continue;
        if (record.final) observeTimestamp(record.final.deliveredAtMs);
        if (record.scheduleResultRejected) observeTimestamp(record.scheduleResultRejected.rejectedAtMs);
        if (record.publication) {
          observeTimestamp(record.publication.scheduleResultEventAtMs ?? record.publication.startedAtMs);
        }
      }
      let eventAtMs = Math.max(Date.now(), reserved + 1, observed + 1);
      if (!isOrderableMs(eventAtMs)) {
        // The persisted counter is saturated/corrupt (real wall-clock events
        // are far below MAX_SAFE_INTEGER). Discard the impossible reserved
        // value and rebuild from wall clock + valid observed records so we
        // never persist an unorderable timestamp that would make the final
        // record unreadable.
        reserved = 0;
        eventAtMs = Math.max(Date.now(), observed + 1);
        if (!isOrderableMs(eventAtMs)) {
          throw new Error('Invalid scheduled-result event reservation');
        }
      }
      atomicWriteFileSync(path, JSON.stringify({ version: 1, lastEventMs: eventAtMs }), {
        mode: 0o600, durable: true, followTargetSymlink: false,
      });
      return eventAtMs;
    }, { maxWaitMs: 60_000 });
  }

  requiresOriginalImReply(key: TurnSendLedgerKey): boolean {
    // Strong sidecar survives an old-version writer downgrading the legacy file.
    if (this.fencePathIsSafeFile(this.originalImReplyFencePath(key))) return true;
    if (!this.handoffFenced(key)) return false;
    try {
      return readFileSync(this.handoffFencePath(key), 'utf8') === 'v1-im\n';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  private handoffFencePath(key: TurnSendLedgerKey): string {
    return join(this.sessionDirectory(key.sessionId), `.final-handoff-${this.id(key)}`);
  }

  /**
   * Strong original-IM-reply authority that versions before the create-only
   * protocol never write or remove. A downgrade-capable old writer can replace
   * the legacy fence content (`v1-im` -> `v1`) during a rolling upgrade, but
   * cannot touch this sibling; new-version readers treat its presence as
   * authoritative. Removed together with the record at prune time.
   */
  private originalImReplyFencePath(key: TurnSendLedgerKey): string {
    return `${this.handoffFencePath(key)}.im`;
  }

  private retainedFinalPath(key: TurnSendLedgerKey): string {
    return join(this.sessionDirectory(key.sessionId), `.retained-final-${this.id(key)}`);
  }

  /** Pin acceptance evidence until an independent durable destination record
   * has committed. Written before dispatch, so a partial post-send write never
   * leaves only an expiring receipt. */
  retainFinal(key: TurnSendLedgerKey): void {
    this.ensureSessionDirectory(key);
    atomicWriteFileSync(this.retainedFinalPath(key), 'v1\n',
      { mode: 0o600, durable: true, followTargetSymlink: false });
  }

  releaseRetainedFinal(key: TurnSendLedgerKey): void {
    try { unlinkSync(this.retainedFinalPath(key)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      logger.warn(`[turn-send-ledger] retaining acceptance receipt after cleanup failure: ${String(error)}`); }
  }

  handoffFenced(key: TurnSendLedgerKey): boolean {
    // The strong .im sidecar is itself a fence even when the legacy main file
    // is missing (crash window or old-version prune).
    return this.fencePathIsSafeFile(this.handoffFencePath(key))
      || this.fencePathIsSafeFile(this.originalImReplyFencePath(key));
  }

  private fencePathIsSafeFile(path: string): boolean {
    let stat;
    try { stat = lstatSync(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe final handoff fence');
    return true;
  }

  /** Pre-session-directory layout (flat under the root). Read-only fallback so
   *  records written before the upgrade keep fencing, and stay inspectable and
   *  prunable; every new write goes to {@link recordPath}. */
  private legacyPath(key: TurnSendLedgerKey): string {
    return join(this.directory, `${this.id(key)}.json`);
  }

  private ensureSessionDirectory(key: TurnSendLedgerKey): void {
    const sessionDirectory = this.sessionDirectory(key.sessionId);
    mkdirSync(sessionDirectory, { recursive: true, mode: 0o700 });
    for (const directory of [this.directory, sessionDirectory]) {
      const stat = lstatSync(directory);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Unsafe turn-send ledger directory');
    }
  }

  private fingerprint(content: string): string {
    return createHash('sha256').update(content).digest('hex');
  }

  private validateRecord(record: TurnSendLedgerRecord, expectedId: string): TurnSendLedgerRecord {
    if (!record || typeof record !== 'object' || Array.isArray(record)
      || record.version !== 1 || this.id(record) !== expectedId) {
      throw new Error('Invalid turn-send ledger record');
    }
    if (record.final && (!record.final.fingerprint || !record.final.messageId
      || !isOrderableMs(record.final.deliveredAtMs)
      || (record.final.restoredAtMs !== undefined && !isOrderableMs(record.final.restoredAtMs))
      || (record.final.sentAtMs !== undefined && !isOrderableMs(record.final.sentAtMs)))) {
      throw new Error('Invalid turn-send final record');
    }
    const sequence = record.nonIdempotentSequence;
    if (record.publication && (!/^[a-f0-9]{64}$/.test(record.publication.fingerprint)
      || typeof record.publication.providerUuid !== 'string'
      || !/^[A-Za-z0-9_-]{1,50}$/.test(record.publication.providerUuid)
      || !isOrderableMs(record.publication.startedAtMs)
      || (record.publication.standaloneCard !== undefined
        && (typeof record.publication.standaloneCard?.content !== 'string'
          || !record.publication.standaloneCard.content
          || (record.publication.standaloneCard.msgType !== undefined
            && !['text', 'post'].includes(record.publication.standaloneCard.msgType))
          || typeof record.publication.standaloneCard.uuid !== 'string'
          || !/^[A-Za-z0-9_-]{1,50}$/.test(record.publication.standaloneCard.uuid)))
      || (record.publication.scheduleResultEventAtMs !== undefined
        && !isOrderableMs(record.publication.scheduleResultEventAtMs)))) {
      throw new Error('Invalid turn-send publication record');
    }
    if (record.scheduleResultRejected && (!isOrderableMs(record.scheduleResultRejected.rejectedAtMs)
      || record.final || sequence)) {
      throw new Error('Invalid scheduled-result rejection record');
    }
    if (sequence && (
      !sequence.fingerprint
      || !sequence.target
      || !Number.isSafeInteger(sequence.stepCount)
      || (sequence.sentAtMs !== undefined && !isOrderableMs(sequence.sentAtMs))
      || sequence.stepCount <= 0
      || !Number.isSafeInteger(sequence.completedSteps)
      || sequence.completedSteps < 0
      || sequence.completedSteps > sequence.stepCount
      || (sequence.inFlightStep !== undefined && (
        !Number.isSafeInteger(sequence.inFlightStep)
        || sequence.inFlightStep !== sequence.completedSteps
        || sequence.inFlightStep >= sequence.stepCount
      ))
    )) {
      throw new Error('Invalid turn-send non-idempotent sequence record');
    }
    return record;
  }

  /** Like readPath, but a record that vanished after the directory snapshot yields undefined. */
  private readPathIfPresent(path: string): TurnSendLedgerRecord | undefined {
    try { return this.readPath(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  private readPath(path: string): TurnSendLedgerRecord {
    const parent = dirname(path);
    for (const directory of parent === this.directory ? [this.directory] : [this.directory, parent]) {
      const stat = lstatSync(directory);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Unsafe turn-send ledger record');
    }
    const fileStat = lstatSync(path);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw new Error('Unsafe turn-send ledger record');
    }
    const file = basename(path);
    if (!TURN_SEND_LEDGER_RECORD_RE.test(file)) throw new Error('Invalid turn-send ledger filename');
    const record = this.validateRecord(
      JSON.parse(readFileSync(path, 'utf8')) as TurnSendLedgerRecord,
      file.slice(0, -'.json'.length),
    );
    if (parent !== this.directory && record.sessionId !== basename(parent)) {
      throw new Error('Turn-send ledger record is filed under another session');
    }
    return record;
  }

  private existingPath(key: TurnSendLedgerKey): string | undefined {
    const path = this.recordPath(key);
    if (existsSync(path)) return path;
    const legacy = this.legacyPath(key);
    return existsSync(legacy) ? legacy : undefined;
  }

  read(key: TurnSendLedgerKey): TurnSendLedgerRecord | undefined {
    const path = this.existingPath(key);
    if (!path) return undefined;
    try {
      return this.readPath(path);
    } catch (error) {
      // A concurrent prune/delete between existence check and read means the
      // record is gone; treat it as absent rather than surface a spurious
      // verification failure (invalid/symlink records still throw).
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  readFinalForAttempt(key: TurnSendLedgerKey): TurnSendLedgerRecord['final'] {
    const record = this.read(key);
    return record?.dispatchAttempt === key.dispatchAttempt ? record?.final : undefined;
  }

  /** Completed finals recorded for one session. Terminal receipts use this to
   *  detect a final that already answered the same visible position after a
   *  queued duplicate turn's inbound message arrived, so that turn cannot
   *  later post a contradictory "no reply needed" receipt. */
  listFinalsForSession(filter: { larkAppId: string; sessionId: string }): TurnSendLedgerRecord[] {
    const records: TurnSendLedgerRecord[] = [];
    const collect = (directory: string): void => {
      let directoryStat;
      try { directoryStat = lstatSync(directory); } catch { return; }
      if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) return;
      for (const file of readdirSync(directory).filter(entry => TURN_SEND_LEDGER_RECORD_RE.test(entry)).sort()) {
        try {
          const record = this.readPath(join(directory, file));
          if (record.larkAppId !== filter.larkAppId || record.sessionId !== filter.sessionId || !record.final) continue;
          records.push(record);
        } catch {
          // A torn or foreign record must not hide a valid final for another turn.
        }
      }
    };
    // Current per-session layout.
    try { collect(this.sessionDirectory(filter.sessionId)); } catch { /* unsafe path */ }
    // Legacy flat layout (<ledger-root>/<hash>.json): readFinalForAttempt still
    // reads it via legacyPath, so the cross-turn matcher must see it too.
    collect(this.directory);
    return records;
  }

  private write(key: TurnSendLedgerKey, record: TurnSendLedgerRecord): void {
    atomicWriteFileSync(this.recordPath(key), JSON.stringify(record), {
      mode: 0o600,
      followTargetSymlink: false,
      durable: true,
    });
    // The session-directory copy is now authoritative; drop the legacy one so
    // inspect/prune never see two states for one turn.
    rmSync(this.legacyPath(key), { force: true });
  }

  /** Every record file: legacy flat ones plus one level of session directories. */
  private recordPaths(): string[] {
    const paths: string[] = [];
    let entries: string[];
    try { entries = readdirSync(this.directory).sort(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return paths;
      throw error;
    }
    for (const name of entries) {
      const path = join(this.directory, name);
      if (TURN_SEND_LEDGER_RECORD_RE.test(name)) {
        paths.push(path);
        continue;
      }
      if (!TURN_SEND_LEDGER_SESSION_RE.test(name)) continue;
      let stat;
      try { stat = lstatSync(path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      let files: string[];
      try { files = readdirSync(path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      for (const file of files.filter(entry => TURN_SEND_LEDGER_RECORD_RE.test(entry)).sort()) {
        paths.push(join(path, file));
      }
    }
    return paths;
  }

  private inspection(record: TurnSendLedgerRecord): TurnSendLedgerInspection {
    const identity = {
      larkAppId: record.larkAppId,
      sessionId: record.sessionId,
      turnId: record.turnId,
    };
    if (record.final) {
      return {
        ...identity,
        state: 'completed',
        messageId: record.final.messageId,
        deliveredAtMs: record.final.deliveredAtMs,
      };
    }
    const sequence = record.nonIdempotentSequence;
    if (!sequence && record.publication) return {
      ...identity, state: 'in_flight', target: record.publication.providerUuid,
      stepCount: 1, completedSteps: 0, inFlightStep: 1,
    };
    if (!sequence && record.scheduleResultRejected) return {
      ...identity, state: 'rejected', rejectedAtMs: record.scheduleResultRejected.rejectedAtMs,
    };
    if (!sequence) throw new Error('Invalid empty turn-send ledger record');
    return {
      ...identity,
      state: sequence.inFlightStep === undefined ? 'incomplete' : 'in_flight',
      target: sequence.target,
      stepCount: sequence.stepCount,
      completedSteps: sequence.completedSteps,
      ...(sequence.inFlightStep === undefined ? {} : { inFlightStep: sequence.inFlightStep + 1 }),
    };
  }

  /** Resolve hashed filenames back to operator-facing session/turn identities. */
  inspect(
    filter: { larkAppId?: string; sessionId?: string; turnId?: string } = {},
    options: { tolerateMissing?: boolean } = {},
  ): TurnSendLedgerInspection[] {
    if (!existsSync(this.directory)) return [];
    const directoryStat = lstatSync(this.directory);
    if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
      throw new Error('Unsafe turn-send ledger directory');
    }
    const records: TurnSendLedgerInspection[] = [];
    for (const path of this.recordPaths()) {
      // A sweep running inside prune must not abort the whole round when a
      // record is migrated or deleted after this enumeration snapshot.
      const record = options.tolerateMissing ? this.readPathIfPresent(path) : this.readPath(path);
      if (!record) continue;
      if (filter.larkAppId && record.larkAppId !== filter.larkAppId) continue;
      if (filter.sessionId && record.sessionId !== filter.sessionId) continue;
      if (filter.turnId && record.turnId !== filter.turnId) continue;
      records.push(this.inspection(record));
    }
    return records;
  }

  /**
   * Human reconciliation for a provider response whose acceptance is unknown.
   * `delivered` advances past the uncertain step; `not-delivered` makes that
   * same step eligible for retry. Both preserve all earlier checkpoints.
   */
  async resolveUnknownStep(
    key: TurnSendLedgerKey,
    outcome: 'delivered' | 'not-delivered',
  ): Promise<TurnSendLedgerInspection> {
    if (outcome !== 'delivered' && outcome !== 'not-delivered') {
      throw new Error('Unknown turn-send recovery outcome');
    }
    if (!this.existingPath(key)) throw new Error('Turn-send ledger record not found');
    this.ensureSessionDirectory(key);
    return withFileLock(this.recordPath(key), async () => {
      const record = this.read(key);
      const sequence = record?.nonIdempotentSequence;
      if (!record || record.final || sequence?.inFlightStep === undefined) {
        throw new Error('Turn-send ledger has no unknown in-flight step to resolve');
      }
      if (outcome === 'delivered') sequence.completedSteps = sequence.inFlightStep + 1;
      delete sequence.inFlightStep;
      this.write(key, record);
      return this.inspection(record);
    }, { maxWaitMs: 60_000 });
  }

  /** Delete only safely completed records after the retention horizon. */
  async pruneCompleted(nowMs = Date.now()): Promise<{ removed: number; retained: number }> {
    if (!existsSync(this.directory)) return { removed: 0, retained: 0 };
    const directoryStat = lstatSync(this.directory);
    if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
      throw new Error('Unsafe turn-send ledger directory');
    }
    if (!Number.isFinite(nowMs)) throw new Error('Invalid turn-send ledger prune time');
    const cutoffMs = nowMs - TURN_SEND_LEDGER_COMPLETED_RETENTION_MS;
    let removed = 0;
    let retained = 0;
    const paths = this.recordPaths();
    const rejectedPaths = new Set<string>();
    for (const path of paths) {
      // The record may vanish between the snapshot and this read.
      const record = this.readPathIfPresent(path);
      if (!record) continue;
      if (record.scheduleResultRejected && !record.final && !record.publication) rejectedPaths.add(path);
    }
    // Completed bodies are pruned before rejection tombstones. A newer rejection
    // therefore never disappears while an older completed body remains visible.
    for (const path of paths) {
      if (rejectedPaths.has(path)) continue;
      try {
        const snapshot = this.readPathIfPresent(path);
        if (!snapshot) continue;
        if (snapshot.scheduleResultRejected && !snapshot.final && !snapshot.publication) continue;
        const lockPath = this.recordPath(snapshot);
        if (lockPath !== path) this.ensureSessionDirectory(snapshot);
        await withFileLock(lockPath, async () => {
          const record = this.readPathIfPresent(path);
          if (!record) return;
          if (record.scheduleResultRejected && !record.final && !record.publication) return;
          if (existsSync(this.retainedFinalPath(record))) { retained++; return; }
          if (record.final && (record.final.restoredAtMs ?? record.final.deliveredAtMs) <= cutoffMs) {
            // Only a scheduled turn's still-uncertain protected arm needs the
            // ordinary final to preserve delivered precedence. Human turns never
            // consult scheduled settlement, and a completed protected primary is
            // itself sufficient evidence after this ordinary record expires.
            const protectedFinal = parseScheduledTurnId(record.turnId)
              ? new ProtectedResultStore(this.dataDir)
                .finalDeliveryStatus(record.larkAppId, record.sessionId, record.turnId)
              : undefined;
            if (protectedFinal?.uncertain && !protectedFinal.completed?.length) {
              retained++;
              return;
            }
            unlinkSync(path);
            if (lockPath === path || !existsSync(lockPath)) {
              rmSync(this.handoffFencePath(record), { force: true });
              rmSync(this.originalImReplyFencePath(record), { force: true });
              rmSync(this.scheduleFailurePath(record), { force: true });
            }
            removed++;
          } else {
            retained++;
          }
        }, { maxWaitMs: 0 });
      } catch (error) {
        if (!(error instanceof FileLockTimeoutError)) throw error;
        // A live send owns this record. Retain it and let a later sweep retry;
        // maintenance must never wait behind the delivery correctness path.
        retained++;
      }
    }
    for (const path of rejectedPaths) {
      try {
        const snapshot = this.readPathIfPresent(path);
        if (!snapshot) continue;
        const separator = snapshot.turnId.lastIndexOf(':');
        if (separator < 0) throw new Error('Invalid scheduled-result rejection key');
        const targetPrefix = snapshot.turnId.slice(0, separator);
        const serializationKey = { larkAppId: snapshot.larkAppId, sessionId: snapshot.sessionId,
          turnId: `${targetPrefix}:serialization` };
        const lockPath = this.recordPath(snapshot);
        if (lockPath !== path) this.ensureSessionDirectory(snapshot);
        await withFileLock(this.recordPath(serializationKey), async () => {
          const record = this.readPathIfPresent(path);
          if (!record) return;
          const rejected = record.scheduleResultRejected;
          if (!rejected || record.final || record.publication || record.nonIdempotentSequence) return;
          if (existsSync(this.retainedFinalPath(record)) || rejected.rejectedAtMs > cutoffMs) {
            retained++;
            return;
          }
          // Do not delete the newer rejection while an older completed body is
          // still visible (including a busy record retained by the first pass).
          // The target lock also prevents an older in-flight publication from
          // recovering into that empty window before this tombstone is removed.
          const hasOlderCompleted = this.inspect({ larkAppId: record.larkAppId, sessionId: record.sessionId },
            { tolerateMissing: true })
            .some(candidate => candidate.state === 'completed'
              && candidate.turnId.startsWith(`${targetPrefix}:`)
              && candidate.deliveredAtMs <= rejected.rejectedAtMs);
          if (hasOlderCompleted) {
            retained++;
            return;
          }
          await withFileLock(lockPath, async () => {
            const current = this.readPathIfPresent(path);
            if (!current) return;
            if (current.final || current.publication || current.nonIdempotentSequence
              || current.scheduleResultRejected?.rejectedAtMs !== rejected.rejectedAtMs) return;
            unlinkSync(path);
            if (lockPath === path || !existsSync(lockPath)) {
              rmSync(this.handoffFencePath(current), { force: true });
              rmSync(this.originalImReplyFencePath(current), { force: true });
              rmSync(this.scheduleFailurePath(current), { force: true });
            }
            removed++;
          }, { maxWaitMs: 0 });
        }, { maxWaitMs: 0 });
      } catch (error) {
        if (!(error instanceof FileLockTimeoutError)) throw error;
        retained++;
      }
    }
    await this.pruneScheduleResultReservations(cutoffMs);
    return { removed, retained };
  }

  private async pruneScheduleResultReservations(cutoffMs: number): Promise<void> {
    const reservationPaths = this.scheduleResultReservationPaths();
    if (reservationPaths.length === 0) return;

    const liveReservationPaths = new Set<string>();
    for (const path of this.recordPaths()) {
      const record = this.readPathIfPresent(path);
      if (!record) continue;
      const reservationPath = this.scheduleResultReservationPathForRecord(record);
      if (reservationPath) liveReservationPaths.add(reservationPath);
    }

    for (const path of reservationPaths) {
      if (liveReservationPaths.has(path)) continue;
      try {
        await withFileLock(path, async () => {
          let stat;
          try { stat = lstatSync(path); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
            throw error;
          }
          if (!stat.isFile() || stat.isSymbolicLink()) {
            throw new Error('Unsafe scheduled-result event reservation');
          }
          // Re-verify under the reservation lock that no live target record
          // appeared in this session (or the legacy flat root) after the pre-scan.
          const sessionId = basename(dirname(path));
          for (const recordPath of this.recordPathsForSession(sessionId)) {
            const record = this.readPathIfPresent(recordPath);
            if (!record) continue;
            if (this.scheduleResultReservationPathForRecord(record) === path) return;
          }
          // A new reservation atomically refreshes both mtime and lastEventMs
          // while holding this same lock. Retain unless both are past cutoff.
          if (stat.mtimeMs > cutoffMs) return;
          let raw: string;
          try { raw = readFileSync(path, 'utf8'); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
            throw error;
          }
          let validEventMs: number | undefined;
          try {
            const parsed = JSON.parse(raw) as unknown;
            // Mirror reserveScheduleResultEventAtMs's schema exactly: an
            // invalid/unsafe/un-incrementable lastEventMs must not outrun the
            // mtime gate, or an expired orphan could be retained forever while
            // reserve rejects it (including the MAX_SAFE_INTEGER upper bound).
            if (
              parsed && typeof parsed === 'object' && !Array.isArray(parsed)
              && (parsed as { version?: unknown }).version === 1
              && isOrderableMs((parsed as { lastEventMs?: unknown }).lastEventMs)
            ) {
              validEventMs = (parsed as { lastEventMs: number }).lastEventMs;
            }
          } catch {
            // Corrupt JSON in an expired orphan falls back to mtime cleanup.
          }
          if (validEventMs !== undefined && validEventMs > cutoffMs) return;
          unlinkSync(path);
        }, { maxWaitMs: 0 });
      } catch (error) {
        if (!(error instanceof FileLockTimeoutError)) throw error;
        // A live reservation is publishing; the next daily sweep can retry.
      }
    }
  }

  /**
   * Cheap startup/send-path trigger around the full prune. The marker check is
   * repeated under one directory-scoped lock so concurrent short-lived CLI
   * processes cannot all scan the ledger at once.
   */
  async pruneCompletedIfDue(nowMs = Date.now()): Promise<{
    ran: boolean;
    removed: number;
    retained: number;
  }> {
    if (!Number.isFinite(nowMs)) throw new Error('Invalid turn-send ledger prune time');
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const dirStat = lstatSync(this.directory);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error('Unsafe turn-send ledger directory');
    const markerPath = join(this.directory, TURN_SEND_LEDGER_PRUNE_MARKER);
    const readLastRun = (): number | undefined => {
      let stat;
      try { stat = lstatSync(markerPath); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Unsafe turn-send ledger prune marker');
      let raw: string;
      try { raw = readFileSync(markerPath, 'utf8'); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
        const lastRunMs = (parsed as { lastRunMs?: unknown }).lastRunMs;
        return typeof lastRunMs === 'number' && Number.isFinite(lastRunMs)
          ? lastRunMs
          : undefined;
      } catch {
        return undefined;
      }
    };
    const due = (lastRunMs: number | undefined): boolean =>
      lastRunMs === undefined || lastRunMs > nowMs || nowMs - lastRunMs >= TURN_SEND_LEDGER_PRUNE_INTERVAL_MS;
    if (!due(readLastRun())) return { ran: false, removed: 0, retained: 0 };
    try {
      return await withFileLock(markerPath, async () => {
        if (!due(readLastRun())) return { ran: false, removed: 0, retained: 0 };
        const result = await this.pruneCompleted(nowMs);
        atomicWriteFileSync(markerPath, JSON.stringify({ lastRunMs: nowMs }), {
          mode: 0o600,
          followTargetSymlink: false,
          durable: true,
        });
        return { ran: true, ...result };
      }, { maxWaitMs: 0 });
    } catch (error) {
      if (error instanceof FileLockTimeoutError) {
        return { ran: false, removed: 0, retained: 0 };
      }
      throw error;
    }
  }

  /**
   * Cheap effect-boundary check used before payload preparation that itself may
   * call external providers (TTS/uploads/lookups). `execute` repeats the same
   * decision under the publication lock, so this is an early fail-closed gate,
   * not the concurrency authority.
   *
   * `legacyRenderedContent` is an alternative identity serialization whose
   * fingerprint older ledger finals may carry (e.g. before the
   * `pluginCardActionId` identity dimension was added). A final matching only
   * the legacy fingerprint is returned as a replay with `matchedLegacy: true`
   * so callers can avoid writing a fresh ownership binding for a record that
   * predates provenance. The legacy bridge is read-only reuse: it never mints
   * a new final or weakens the current-identity collision check for new records.
   */
  async replayOrThrow(
    key: TurnSendLedgerKey,
    kind: TurnSendKind,
    renderedContent: string,
    legacyRenderedContent?: string,
  ): Promise<TurnSendLedgerResult | undefined> {
    this.ensureSessionDirectory(key);
    return withFileLock(this.recordPath(key), async () => {
      const record = this.read(key);
      const final = record?.final;
      const requestFingerprint = this.fingerprint(renderedContent);
      const legacyFingerprint = legacyRenderedContent !== undefined
        ? this.fingerprint(legacyRenderedContent)
        : undefined;
      const fingerprintMatchesRequest = (stored: string): boolean =>
        stored === requestFingerprint
        || (legacyFingerprint !== undefined && stored === legacyFingerprint);
      if (!final && record?.publication && kind !== 'auxiliary') {
        if (kind === 'progress' || !fingerprintMatchesRequest(record.publication.fingerprint)) {
          throw new Error('本轮 final 投递结果未知，不能发布另一份正文或 progress；请先核对 turn-send-ledger');
        }
        this.assertPublicationRetry(record.publication);
      }
      if (!final || kind === 'auxiliary') return undefined;
      if (kind === 'progress') {
        throw new Error('本轮 final 已完成，不能再发送 progress；如需补充消息，请使用 --response-kind auxiliary');
      }
      const currentMatch = final.fingerprint === requestFingerprint;
      const legacyMatch = !currentMatch
        && legacyFingerprint !== undefined
        && final.fingerprint === legacyFingerprint;
      if (!currentMatch && !legacyMatch) {
        throw new Error('本轮 final 已投递，但本次请求的目标、提及或附件与已投递请求不同；如需补充消息，请使用 --response-kind auxiliary');
      }
      return {
        messageId: final.messageId,
        replayed: true,
        ...(final.sentAtMs !== undefined && final.sentAtMsDerived !== true ? { sentAtMs: final.sentAtMs } : {}),
        ...(legacyMatch ? { matchedLegacy: true as const } : {}),
      };
    }, { maxWaitMs: 60_000 });
  }

  /** Rebuild a pruned final receipt from separately verified durable delivery
   * evidence. This performs no provider I/O. A conflicting ledger state fails
   * closed; a crash after this write is recoverable by the ordinary replay path. */
  async restoreFinalReceipt(
    key: TurnSendLedgerKey,
    renderedContent: string,
    receipt: { messageId: string; sentAtMs: number; deliveredAtMs?: number },
  ): Promise<TurnSendLedgerResult> {
    if (!receipt.messageId.trim()) throw new Error('Cannot restore a final receipt without its message id');
    this.ensureSessionDirectory(key);
    return withFileLock(this.recordPath(key), async () => {
      const record = this.read(key) ?? { ...key, version: 1 as const };
      const fingerprint = this.fingerprint(renderedContent);
      if (record.final) {
        if (record.final.fingerprint !== fingerprint) {
          throw new Error('本轮 final 已投递，但本次请求与已投递记录不同；如需补充消息，请使用 --response-kind auxiliary');
        }
        return {
          messageId: record.final.messageId,
          replayed: true,
          ...(record.final.sentAtMs !== undefined && record.final.sentAtMsDerived !== true
            ? { sentAtMs: record.final.sentAtMs }
            : {}),
        };
      }
      if (record.publication && record.publication.fingerprint !== fingerprint) {
        throw new Error('本轮 final 投递结果未知，不能恢复另一份请求；请先核对 turn-send-ledger');
      }
      if (record.nonIdempotentSequence) {
        throw new Error('本轮存在未完成的分块投递，不能从卡片回执覆盖；请先核对 turn-send-ledger');
      }
      const sentAtMs = normalizeSentAtMs(receipt.sentAtMs);
      if (sentAtMs === undefined) throw new Error('Cannot restore a final receipt without its original receipt time');
      const deliveredAtMs = normalizeSentAtMs(receipt.deliveredAtMs) ?? sentAtMs;
      record.final = { fingerprint, messageId: receipt.messageId, deliveredAtMs, sentAtMs, restoredAtMs: Date.now() };
      delete record.scheduleResultRejected;
      delete record.publication;
      this.write(key, record);
      return { messageId: receipt.messageId, replayed: false, sentAtMs };
    }, { maxWaitMs: 60_000 });
  }

  async execute(
    key: TurnSendLedgerKey,
    kind: TurnSendKind,
    renderedContent: string,
    dispatch: (providerUuid?: string, context?: TurnSendDispatchContext) => Promise<string>,
    options: { fenced?: boolean; providerUuid?: string; reuseExistingFinal?: boolean; sentAtMs?: number; marker?: TurnSendLedgerMarkerSource; beforeDispatch?: () => void; noSideEffect?: (error: unknown) => boolean; resolveSettledAbsorbedTurnIds?: () => string[] | undefined; absorbedSettlementIneligible?: boolean; legacyRenderedContent?: string; identityInput?: TurnRequestIdentityInput; scheduleResultEventAtMs?: number } = {},
  ): Promise<TurnSendLedgerResult> {
    if (options.scheduleResultEventAtMs !== undefined
      && !isOrderableMs(options.scheduleResultEventAtMs)) {
      throw new Error('Invalid scheduled-result publication event time');
    }
    this.ensureSessionDirectory(key);
    return this.withExecutionLock(key, async () => {
      const record = this.read(key) ?? { ...key, version: 1 as const };
      if (kind === 'final' && (record.final || record.publication)
        && record.dispatchAttempt !== key.dispatchAttempt && this.requiresOriginalImReply(key)) {
        // The logical turn still owns only one provider effect. A receipt (or
        // uncertain send) from an older execution cannot settle a new attempt.
        throw new FinalPublicationUnknownError();
      }
      if (!record.final && record.nonIdempotentSequence) {
        const step = record.nonIdempotentSequence.inFlightStep;
        if (step !== undefined) {
          throw new Error(`第 ${step + 1} 个投递分块的结果未知；请先运行 botmux turn-send-ledger inspect，再核对并使用 resolve 恢复`);
        }
        throw new Error('本轮存在未完成的分块投递；请重试原 final 请求，或运行 botmux turn-send-ledger inspect 查看状态');
      }
      if (record.final && kind !== 'auxiliary') {
        if (kind === 'progress') {
          throw new Error('本轮 final 已完成，不能再发送 progress；如需补充消息，请使用 --response-kind auxiliary');
        }
        const requestFingerprint = this.fingerprint(renderedContent);
        const currentMatch = record.final.fingerprint === requestFingerprint;
        const legacyFingerprint = options.legacyRenderedContent !== undefined
          ? this.fingerprint(options.legacyRenderedContent)
          : undefined;
        const legacyMatch = !currentMatch
          && legacyFingerprint !== undefined
          && record.final.fingerprint === legacyFingerprint;
        if (!options.reuseExistingFinal && !currentMatch && !legacyMatch) {
          throw new Error('本轮 final 已投递，但本次请求的目标、提及或附件与已投递请求不同；如需补充消息，请使用 --response-kind auxiliary');
        }
        return {
          messageId: record.final.messageId,
          replayed: true,
          ...(record.final.sentAtMs !== undefined && record.final.sentAtMsDerived !== true ? { sentAtMs: record.final.sentAtMs } : {}),
          ...(legacyMatch ? { matchedLegacy: true as const } : {}),
        };
      }

      const fingerprint = this.fingerprint(renderedContent);
      const legacyFingerprint = options.legacyRenderedContent !== undefined
        ? this.fingerprint(options.legacyRenderedContent)
        : undefined;
      const publication = record.publication;
      const scheduleResultEventAtMs = options.scheduleResultEventAtMs === undefined ? undefined
        : publication?.scheduleResultEventAtMs ?? publication?.startedAtMs ?? options.scheduleResultEventAtMs;
      // True when the recovery is grounded in a pre-identity-schema-v2
      // publication fingerprint (upgrade-era in-flight send retried with the
      // new identity). The recovered message is the OLD delivery; callers must
      // not claim its provenance from the retry's plugin argument.
      let legacyGrounding = false;
      if (publication && kind !== 'auxiliary') {
        const publicationMatchesCurrent = publication.fingerprint === fingerprint;
        const publicationMatchesLegacy = !publicationMatchesCurrent
          && legacyFingerprint !== undefined
          && publication.fingerprint === legacyFingerprint;
        if (kind !== 'final' || (!publicationMatchesCurrent && !publicationMatchesLegacy)) {
          throw new Error('本轮 final 投递结果未知，不能发布另一份正文或 progress；请先核对 turn-send-ledger');
        }
        if (publicationMatchesLegacy) legacyGrounding = true;
        // The persisted publication.providerUuid is reused below, so an
        // upgrade-era in-flight send retried with the new identity shape keeps
        // its idempotency key instead of minting a second provider effect.
        this.assertPublicationRetry(publication);
      }
      // Provider idempotency UUID resolution for finals.
      //
      // Precedence: a live in-record publication UUID (upgrade recovery of an
      // in-flight send) > an explicit caller UUID (worker bridge / handoff
      // transports) > the durable version-independent lineage registry (Option
      // B, PR #4872 R22 / Kimi review 6251740721) > the deterministic
      // current-fingerprint derivation.
      //
      // The deterministic candidate is derived from the CURRENT fingerprint,
      // which includes the plugin attribution dimension, so two different
      // plugin requests in the same turn get distinct Feishu keys even when
      // their stripped v1 legacy bases coincide (R19 providerUuidCollision).
      // The lineage registry persists the UUID under a key that ignores the
      // identity schema `version` tag but keeps every semantic field (incl.
      // pluginCardActionId); `bindOrGet` is atomic first-writer-wins and runs
      // BEFORE dispatch, so concurrent retries converge on one UUID.
      //
      // The registry is a cross-record recovery enhancement, NOT a new send
      // fence: a registry fault must never veto an authoritative publication/
      // explicit UUID, and the fresh-mint path falls back to the deterministic
      // derivation (pre-R22 behavior).
      let providerUuid: string | undefined;
      if (kind === 'final') {
        const ledgerId = this.id(key);
        const deterministicUuid = `bts_${createHash('sha256').update(`${ledgerId}:${fingerprint}`).digest('hex').slice(0, 32)}`;
        const lineageKey = options.identityInput
          ? buildProviderLineageKey({ ledgerId, identity: options.identityInput })
          : lineageKeyForRenderedContent(ledgerId, renderedContent);
        const lineageMeta = {
          lineageKey,
          ledgerId,
          currentFingerprint: fingerprint,
          ...(legacyFingerprint !== undefined ? { legacyFingerprint } : {}),
        };
        let registry: ProviderUuidRegistryStore | undefined;
        try {
          registry = this.providerUuidRegistry();
        } catch (err) {
          logger.warn(`[turn-send-ledger] provider UUID registry unavailable: ${(err as Error)?.message ?? String(err)}`);
        }
        const associateLineage = (uuid: string): void => {
          if (!registry) return;
          try {
            registry.bindOrGet({ ...lineageMeta, providerUuid: uuid });
          } catch (err) {
            logger.warn(`[turn-send-ledger] lineage bind failed: ${(err as Error)?.message ?? String(err)}`);
          }
        };
        if (publication?.providerUuid) {
          providerUuid = publication.providerUuid;
          associateLineage(providerUuid);
        } else if (options.providerUuid) {
          providerUuid = options.providerUuid;
          associateLineage(providerUuid);
        } else if (registry) {
          try {
            // The lineage key is derived from the STRUCTURED identity input
            // whenever the caller supplies it (the production cli always
            // does, via executeTurnPrimary): that key is version-tag-free but
            // retains the pluginCardActionId dimension, so it correlates a
            // v1<->v2 serialization drift of the SAME logical request while
            // keeping plugin A/B lineages distinct.
            //
            // We deliberately do NOT auto-recover through a legacy key derived
            // from a plugin-stripped v1 STRING when no structured input is
            // present: that serialization is lossy (v1 of plugin-A, plugin-B
            // and a plain request are byte-identical), so first-writer reuse
            // on that key reopens the R19 A/B collision in a mixed
            // v1-primary -> other-plugin-v2-retry interleaving (independent
            // adversarial S3/S4, review of R24). String-only callers/tests
            // keep the deterministic current-fingerprint derivation; stored
            // v1 ledger RECORDS are still accepted by the legacy fingerprint
            // bridge above.
            const binding = registry.bindOrGet({ ...lineageMeta, providerUuid: deterministicUuid });
            providerUuid = binding.providerUuid;
          } catch (err) {
            logger.warn(`[turn-send-ledger] lineage resolution failed, using deterministic UUID: ${(err as Error)?.message ?? String(err)}`);
            providerUuid = deterministicUuid;
          }
        } else {
          providerUuid = deterministicUuid;
        }
      }
      options.beforeDispatch?.();
      // handoffFenced includes the strong .im sidecar, so a crash/old-prune
      // state with only the sidecar still checkpoints publication and remains
      // recoverable after a lost provider response.
      if (kind === 'final' && (publication || options.fenced || this.handoffFenced(key))) {
        if (!providerUuid || !/^[A-Za-z0-9_-]{1,50}$/.test(providerUuid)) throw new Error('Invalid final provider UUID');
        record.publication ??= { fingerprint, providerUuid, startedAtMs: Date.now(),
          ...(options.scheduleResultEventAtMs === undefined
            ? {} : { scheduleResultEventAtMs: options.scheduleResultEventAtMs }) };
        this.write(key, record);
      }
      const sentAtMs = record.publication?.startedAtMs ?? Date.now();
      let messageId: string;
      try {
        messageId = await dispatch(providerUuid, kind !== 'final' ? undefined : {
          reusedPublication: !!publication,
          standaloneCard: publication?.standaloneCard,
          checkpointCard: card => {
            // Only the first attempt can select a new layout. On recovery even
            // a definite refusal cannot disprove an earlier lost receipt.
            if (publication || !providerUuid || !card.content || typeof card.uuid !== 'string' || !/^[A-Za-z0-9_-]{1,50}$/.test(card.uuid)) {
              throw new FinalPublicationUnknownError();
            }
            record.publication ??= { fingerprint, providerUuid, startedAtMs: sentAtMs };
            record.publication.standaloneCard = card;
            this.write(key, record);
          },
          checkRetryWindow: () => {
            if (record.publication) this.assertPublicationRetry(record.publication);
          },
        });
      } catch (error) {
        if (record.publication && options.noSideEffect?.(error)) {
          // A rejection proves this call had no effect, not that an earlier
          // timed-out call was rejected. Preserve the earlier uncertainty.
          if (publication) throw new FinalPublicationUnknownError();
          delete record.publication;
          if (kind === 'final' && options.scheduleResultEventAtMs !== undefined) {
            // Keep a per-publication tombstone. Removing this content key would
            // leave only an older completed body and falsely settle delivered.
            record.scheduleResultRejected = { rejectedAtMs: scheduleResultEventAtMs ?? options.scheduleResultEventAtMs };
            this.write(key, record);
          } else if (!record.final && !record.nonIdempotentSequence) rmSync(this.recordPath(key), { force: true });
          else this.write(key, record);
        }
        throw error;
      }
      if (!messageId && kind === 'final') throw new Error('Missing primary message ID');
      const normalizedSentAtMs = normalizeSentAtMs(options.sentAtMs ?? sentAtMs);
      if (kind === 'final') {
        const settledAbsorbedTurnIds = options.resolveSettledAbsorbedTurnIds?.();
        const marker = typeof options.marker === 'function' ? options.marker() : options.marker;
        // A recovery grounded in a legacy (pre-identity-schema-v2) publication
        // delivers the OLD card and must stay anchored to the legacy fingerprint:
        // if the new final stored the current v2 fingerprint, a second identical
        // retry would match "current" and lose matchedLegacy, letting the retry
        // plugin claim the old card's provenance (R16 second-replay takeover).
        // Anchoring to the legacy fp makes every later replay take the legacy
        // branch and keep suppressing the owner write.
        const finalFingerprint = legacyGrounding && legacyFingerprint !== undefined
          ? legacyFingerprint
          : this.fingerprint(renderedContent);
        record.final = {
          fingerprint: finalFingerprint,
          messageId,
          deliveredAtMs: scheduleResultEventAtMs ?? Date.now(),
          ...(normalizedSentAtMs !== undefined ? { sentAtMs: normalizedSentAtMs } : {}),
          ...(options.sentAtMs === undefined && normalizedSentAtMs !== undefined
            ? { sentAtMsDerived: true as const }
            : {}),
          ...(marker ? { marker: snapshotTurnSendLedgerMarker(marker) } : {}),
          ...(settledAbsorbedTurnIds && settledAbsorbedTurnIds.length > 0
            ? { settledAbsorbedTurnIds }
            : {}),
          ...(options.absorbedSettlementIneligible === true
            ? { absorbedSettlementIneligible: true as const }
            : {}),
        };
        delete record.scheduleResultRejected;
        delete record.publication;
        this.write(key, record);
      }
      return {
        messageId,
        replayed: false,
        ...(options.sentAtMs !== undefined && normalizedSentAtMs !== undefined
          ? { sentAtMs: normalizedSentAtMs }
          : {}),
        ...(legacyGrounding ? { matchedLegacy: true as const } : {}),
      };
    });
  }

  private assertPublicationRetry(publication: NonNullable<TurnSendLedgerRecord['publication']>): void {
    const age = Date.now() - publication.startedAtMs;
    if (age < 0 || age >= PROVIDER_TTL_MS['feishu-im'] - 60_000) {
      throw new Error('final_publication_ambiguous: provider UUID 去重窗口已过期，请人工核对；不会自动重发');
    }
  }

  /**
   * Checkpoint a sequence whose provider offers no idempotency key (document
   * comment chunks are the current caller). Each step is marked in-flight and
   * durably written before the provider call. If the process loses the
   * response, a retry fails closed at that step: repeating it could duplicate
   * content already accepted by the provider.
   */
  async executeNonIdempotentSequence(
    key: TurnSendLedgerKey,
    kind: TurnSendKind,
    renderedContent: string,
    stepCount: number,
    dispatchStep: (index: number, effects: NonIdempotentStepEffects) => Promise<void>,
    messageId: string,
    options: { sentAtMs?: number; marker?: TurnSendLedgerMarkerSource; legacyRenderedContent?: string } = {},
  ): Promise<TurnSendLedgerResult> {
    if (kind !== 'final') throw new Error('分块投递只允许 final 回复；请使用 --response-kind final');
    if (!Number.isSafeInteger(stepCount) || stepCount <= 0) throw new Error('Non-idempotent delivery sequence must contain at least one step');
    if (!messageId) throw new Error('Missing non-idempotent delivery message ID');
    this.ensureSessionDirectory(key);
    return withFileLock(this.recordPath(key), async () => {
      const record = this.read(key) ?? { ...key, version: 1 as const };
      if ((record.final || record.publication || record.nonIdempotentSequence)
        && record.dispatchAttempt !== key.dispatchAttempt && this.requiresOriginalImReply(key)) {
        // The logical turn still owns only one provider effect. A receipt (or
        // partial/uncertain send) from an older execution cannot settle a new attempt.
        throw new FinalPublicationUnknownError();
      }
      if (!record.final && record.publication) throw new Error('本轮已有结果未知的 final 投递，请先核对 turn-send-ledger');
      const fingerprint = this.fingerprint(renderedContent);
      const legacyFingerprint = options.legacyRenderedContent !== undefined
        ? this.fingerprint(options.legacyRenderedContent)
        : undefined;
      if (record.final) {
        const currentMatch = record.final.fingerprint === fingerprint;
        const legacyMatch = !currentMatch
          && legacyFingerprint !== undefined
          && record.final.fingerprint === legacyFingerprint;
        if (!currentMatch && !legacyMatch) {
          throw new Error('本轮 final 已投递，但本次请求的目标、提及或附件与已投递请求不同；如需补充消息，请使用 --response-kind auxiliary');
        }
        return {
          messageId: record.final.messageId,
          replayed: true,
          ...(record.final.sentAtMs !== undefined && record.final.sentAtMsDerived !== true ? { sentAtMs: record.final.sentAtMs } : {}),
          ...(legacyMatch ? { matchedLegacy: true as const } : {}),
        };
      }

      const sequence = record.nonIdempotentSequence ?? {
        fingerprint,
        target: messageId,
        stepCount,
        completedSteps: 0,
        sentAtMs: Date.now(),
      };
      const sequenceMatchesCurrent = sequence.fingerprint === fingerprint;
      const sequenceMatchesLegacy = !sequenceMatchesCurrent
        && legacyFingerprint !== undefined
        && sequence.fingerprint === legacyFingerprint;
      if ((!sequenceMatchesCurrent && !sequenceMatchesLegacy)
        || sequence.target !== messageId
        || sequence.stepCount !== stepCount) {
        throw new Error('本轮已开始另一组文档评论分块；请勿更换正文、目标或分块方式。先运行 botmux turn-send-ledger inspect 查看状态');
      }
      if (sequence.inFlightStep !== undefined) {
        throw new Error(`第 ${sequence.inFlightStep + 1} 个投递分块的结果未知；请先运行 botmux turn-send-ledger inspect，再核对并使用 resolve 恢复`);
      }
      delete record.scheduleResultRejected;
      record.nonIdempotentSequence = sequence;

      for (let index = sequence.completedSteps; index < stepCount; index++) {
        let providerRequestInFlight = false;
        const effects: NonIdempotentStepEffects = {
          providerRequestStarted: () => {
            if (providerRequestInFlight) {
              throw new Error(`第 ${index + 1} 个投递分块已有 provider 请求进行中`);
            }
            sequence.inFlightStep = index;
            providerRequestInFlight = true;
            this.write(key, record);
          },
          providerRequestNotDelivered: () => {
            if (!providerRequestInFlight || sequence.inFlightStep !== index) return;
            delete sequence.inFlightStep;
            providerRequestInFlight = false;
            this.write(key, record);
          },
        };
        await dispatchStep(index, effects);
        // Legacy/internal callbacks that return successfully without the newer
        // lifecycle signal are still safe to complete: a returned dispatch has
        // a known outcome. The document-comment caller always signals before its
        // actual POST so crashes retain the durable unknown checkpoint.
        sequence.completedSteps = index + 1;
        delete sequence.inFlightStep;
        this.write(key, record);
      }

      const normalizedSentAtMs = normalizeSentAtMs(options.sentAtMs ?? sequence.sentAtMs);
      const marker = typeof options.marker === 'function' ? options.marker() : options.marker;
      const finalFingerprint = sequenceMatchesLegacy && legacyFingerprint !== undefined
        ? legacyFingerprint
        : fingerprint;
      record.final = {
        fingerprint: finalFingerprint,
        messageId,
        deliveredAtMs: Date.now(),
        ...(normalizedSentAtMs !== undefined ? { sentAtMs: normalizedSentAtMs } : {}),
        ...(options.sentAtMs === undefined && normalizedSentAtMs !== undefined
          ? { sentAtMsDerived: true as const }
          : {}),
        ...(marker ? { marker: snapshotTurnSendLedgerMarker(marker) } : {}),
      };
      delete record.scheduleResultRejected;
      this.write(key, record);
      return {
        messageId,
        replayed: false,
        ...(options.sentAtMs !== undefined && normalizedSentAtMs !== undefined
          ? { sentAtMs: normalizedSentAtMs }
          : {}),
        ...(sequenceMatchesLegacy ? { matchedLegacy: true as const } : {}),
      };
    }, { maxWaitMs: 60_000 });
  }
}
