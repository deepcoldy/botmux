/**
 * Async trigger result store — durably persists asyncReturnSessionId trigger
 * outcomes so `GET /api/sessions/:id/trigger-result` survives a daemon restart.
 *
 * Background: async trigger state normally lives only in memory on the active
 * DaemonSession (`asyncTriggerResults`). A daemon restart (or idle-suspend)
 * drops that Map, which would make a poller see `session_not_found` for a turn
 * that in fact already completed — a false "task lost" for programmatic callers
 * (e.g. the riff task runner) that reconcile purely off this endpoint.
 *
 * This store mirrors frozen-card-store's on-disk contract (atomic tmp+rename
 * under {dataDir}/async-triggers/{sessionId}.json). It holds the final output
 * text so `completed` can be rebuilt from disk after a restart — the CLI
 * transcript is the ultimate source of truth, but insight-layer projections
 * deliberately scrub raw output, so re-parsing them cannot reproduce
 * output.content. Persisting the captured final_output is both cheaper and
 * strictly more faithful than transcript re-parsing across 20+ CLI formats.
 *
 * The file is keyed by botmux sessionId (1:1 with a virtual async session's
 * single turn) and stores every triggerId seen for that session, so both
 * latest-wins polling (by sessionId) and exact-match polling (by triggerId)
 * resolve after a restart.
 */
import { readFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';
import { gatewayMergedTurnsEnabled } from '../core/runtime-mode.js';
import { logger } from '../utils/logger.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';

export interface PersistedAsyncTriggerResult {
  status: 'pending' | 'completed' | 'failed' | 'interrupted';
  createdAt: number;
  /** Daemon-attested at async admission: this exact turn is a verified Ask
   *  continuation whose final also owns a unified reply card. Kept through
   *  terminal rewrites so restart recovery never has to infer that identity. */
  verifiedAskContinuation?: true;
  completedAt?: number;
  content?: string;
  /** Set only when status==='failed'. `dispatch_unknown` is the at-most-once
   *  ambiguous-crash outcome written by the idempotency reconcile/barrier;
   *  `turn_terminal` is an explicit failed/ambiguous terminal emitted by the
   *  still-live worker. */
  failedAt?: number;
  errorCode?: 'no_output' | 'trigger_failed';
  reason?: 'dispatch_unknown' | 'turn_terminal';
  /** Original structured worker terminal code retained for programmatic
   *  callers without widening TriggerResponse.errorCode with provider values. */
  terminalErrorCode?: string;
  /** A caller-authorized turn-level interrupt was delivered to the exact live
   * worker turn. The session deliberately remains open. */
  interruptedAt?: number;
  /** Per-turn token usage captured at completion (codex-app). Optional — omitted
   *  when the turn produced no coherent usage. */
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreateTokens: number;
  };
  /** Set ONLY on a still-`pending` result. A codex-app steer group member that
   *  settled as `steer_superseded` (its content merged into a later turn via
   *  native turn/steer) waits for the group's real final instead of completing
   *  empty or hanging. This points at the IMMEDIATE successor's turnId (FIFO
   *  order; N steers form a chain T1→T2→…→Tn). Poll/boot resolution walks the
   *  chain to the first terminal record and mirrors it back onto this turn. The
   *  live daemon normally fans the real final out in-memory before any poll;
   *  this marker is solely the daemon-restart insurance. */
  steerParkedBy?: string;
  /** A managed gateway's exact Codex PTY execution group. Only the host
   * stores the answer. A pending host can have membership before its final
   * arrives. The reciprocal pointer exists only after atomic settlement. */
  absorbedTurnIds?: string[];
  absorbedIntoTurnId?: string;
}

/** On-disk shape: { ownerLarkAppId, latestTriggerId, results }. ownerLarkAppId
 *  stamps the bot that owns this session so a cross-bot lookup (a request routed
 *  to daemon A carrying a sessionId that belongs to bot B) can be rejected even
 *  after the session record itself is gone. */
interface AsyncTriggerFile {
  ownerLarkAppId?: string;
  latestTriggerId?: string;
  results: Record<string, PersistedAsyncTriggerResult>;
}

function getDir(): string {
  return join(config.session.dataDir, 'async-triggers');
}

function getFilePath(sessionId: string): string {
  return join(getDir(), `${sessionId}.json`);
}

function ensureDir(): void {
  const dir = getDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

function load(sessionId: string): AsyncTriggerFile {
  const fp = getFilePath(sessionId);
  if (!existsSync(fp)) return { results: {} };
  try {
    const data = JSON.parse(readFileSync(fp, 'utf-8')) as AsyncTriggerFile;
    if (!data || typeof data !== 'object' || typeof data.results !== 'object') return { results: {} };
    return { ownerLarkAppId: data.ownerLarkAppId, latestTriggerId: data.latestTriggerId, results: data.results ?? {} };
  } catch (err) {
    logger.debug(`Failed to load async trigger results for ${sessionId}: ${err}`);
    return { results: {} };
  }
}

/** True for a real plain object (rejects arrays and null — both pass a bare
 *  `typeof x === 'object'`). Used by the strict loader/lookup so a JSON file that
 *  is syntactically valid but structurally wrong (`results: []`, a non-object
 *  result) is treated as CORRUPT and throws, rather than silently read as
 *  "no such trigger" and driving a fail-open action (codex #818 strict-shape). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Finite numeric guard for persisted timestamps. JSON exponent overflow such
 *  as `1e400` parses to Infinity, which a bare `typeof === 'number'` check would
 *  accept; a later rewrite then serializes Infinity as `null` and corrupts the
 *  entry. Reject non-finite values at the shape gate (fail-closed). */
function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Runtime shape guard for one persisted result. The strict lookup must not read
 *  a `null` / malformed / invalid-status entry as a usable terminal — nor fold it
 *  into "absent". Present-but-malformed → THROWS (fail-closed).
 *
 *  Validates the STATUS-CONDITIONAL fields too (codex #818 strict-schema): a
 *  `failed` result must be one of the two writer-owned shapes below. A failed
 *  hit with a missing/other `reason` is therefore CORRUPT — and
 *  must throw here rather than pass `status`/`createdAt` only, because a
 *  downstream reader that gates on `reason==='dispatch_unknown'` (the recovery
 *  fence) would otherwise silently treat it as "not the terminal I care about"
 *  and fail-OPEN (replay the turn) instead of fail-closed. `completed` timestamp
 *  fields are likewise type-checked when present. */
function isValidPersistedResult(value: unknown): value is PersistedAsyncTriggerResult {
  if (!isPlainObject(value)) return false;
  const status = value.status;
  if (status !== 'pending' && status !== 'completed' && status !== 'failed' && status !== 'interrupted') return false;
  if (!isFiniteNumber(value.createdAt)) return false;
  if (value.verifiedAskContinuation !== undefined && value.verifiedAskContinuation !== true) return false;
  if (status === 'failed') {
    if (!isFiniteNumber(value.failedAt)) return false;
    if (value.reason === 'dispatch_unknown') {
      if (value.errorCode !== 'no_output') return false;
      if (value.terminalErrorCode !== undefined) return false;
    } else if (value.reason === 'turn_terminal') {
      if (value.errorCode !== 'trigger_failed') return false;
      if (typeof value.terminalErrorCode !== 'string' || value.terminalErrorCode.length === 0) return false;
    } else {
      return false;
    }
  }
  if (status === 'completed' && !isFiniteNumber(value.completedAt)) return false;
  if (status === 'interrupted' && !isFiniteNumber(value.interruptedAt)) return false;
  // steerParkedBy only makes sense on a parked-pending steer member; a present
  // non-string/empty value is a corrupt marker (fail-closed, like the fields
  // above), and it must never ride a terminal record.
  if (value.steerParkedBy !== undefined) {
    if (status !== 'pending' || typeof value.steerParkedBy !== 'string' || value.steerParkedBy.length === 0) return false;
  }
  // Without the gateway opt-in these extension fields are opaque, even if a
  // previous process wrote them in this directory.
  if (value.absorbedTurnIds === undefined && value.absorbedIntoTurnId === undefined) return true;
  if (!gatewayMergedTurnsEnabled()) return true;
  if (value.absorbedTurnIds !== undefined && (!Array.isArray(value.absorbedTurnIds)
    || !value.absorbedTurnIds.every(id => typeof id === 'string' && id.startsWith('trg_'))
    || value.steerParkedBy)) return false;
  if (value.absorbedIntoTurnId !== undefined && (status !== 'completed' || value.content !== ''
    || typeof value.absorbedIntoTurnId !== 'string' || !value.absorbedIntoTurnId.startsWith('trg_')
    || value.absorbedTurnIds)) return false;
  return true;
}

/** STRICT loader for the authoritative failed-evidence RMW: ONLY a genuinely
 *  absent file (ENOENT) is treated as empty. A present-but-unreadable file
 *  (EIO/EACCES), corrupt JSON, or invalid shape THROWS — the soft `load()` would
 *  fold these into `{results:{}}`, and recordFailedStrict would then durably
 *  OVERWRITE a file that might hold a `completed` proof or another owner's data
 *  (finding: strict write over a soft read defeats completed-wins/owner-proof).
 *  Shape check is strict about PLAIN objects: `results: []` (an array — also
 *  `typeof === 'object'`) or a non-string owner/latest is corrupt, not empty
 *  (codex #818 strict-shape: an array `results` slipped through the bare
 *  `typeof` gate and was misread as "no trigger"). */
function loadStrict(sessionId: string): AsyncTriggerFile {
  const fp = getFilePath(sessionId);
  try { readFileSync(fp, 'utf-8'); }
  catch (err: any) {
    if (err?.code === 'ENOENT') return { results: {} };
    throw err; // EIO/EACCES/… — do NOT treat as empty
  }
  const data = JSON.parse(readFileSync(fp, 'utf-8')) as AsyncTriggerFile; // corrupt → throw
  if (!isPlainObject(data) || !isPlainObject(data.results)) {
    throw new Error(`corrupt async-trigger file (invalid shape): ${fp}`);
  }
  if (data.ownerLarkAppId !== undefined && typeof data.ownerLarkAppId !== 'string') {
    throw new Error(`corrupt async-trigger file (invalid ownerLarkAppId): ${fp}`);
  }
  if (data.latestTriggerId !== undefined && typeof data.latestTriggerId !== 'string') {
    throw new Error(`corrupt async-trigger file (invalid latestTriggerId): ${fp}`);
  }
  return { ownerLarkAppId: data.ownerLarkAppId, latestTriggerId: data.latestTriggerId, results: data.results ?? {} };
}

/** A well-formed file can still hold a malformed entry; writers must fail
 *  closed (throw → caller logs / propagates) instead of rewriting it. */
function assertWritableEntry(sessionId: string, triggerId: string, prev: unknown): void {
  if (prev !== undefined && !isValidPersistedResult(prev)) {
    throw new Error(`corrupt async-trigger result (invalid shape) for ${sessionId}/${triggerId}`);
  }
}

function save(sessionId: string, file: AsyncTriggerFile): boolean {
  ensureDir();
  try {
    atomicWriteFileSync(getFilePath(sessionId), JSON.stringify(file, null, 2), { followTargetSymlink: false });
    return true;
  } catch (err) {
    logger.debug(`Failed to persist async trigger results for ${sessionId}: ${err}`);
    return false;
  }
}

/** Crash-durable, THROWING save for authoritative failed evidence. Unlike
 *  `save` (best-effort), a write failure here propagates so the caller can treat
 *  a lost dispatch_unknown record as a hard error. */
function saveStrict(sessionId: string, file: AsyncTriggerFile): void {
  ensureDir();
  atomicWriteFileSync(getFilePath(sessionId), JSON.stringify(file, null, 2), {
    durable: true,
    followTargetSymlink: false,
  });
}

/** Record a freshly-armed async trigger as pending. Best-effort; a failed write
 *  only loses the restart-recovery guarantee, never the in-memory path.
 *  `ownerLarkAppId` is REQUIRED — it stamps the owning bot so cross-bot lookups
 *  can be rejected fail-closed (an unstamped file would be un-attributable and
 *  therefore un-servable). Pass '' only in tests that deliberately exercise the
 *  legacy-unstamped path.
 *
 *  Serialized under the per-session file lock against settlement and binding
 *  writers so concurrent or re-entrant calls cannot interleave-clobber sibling
 *  results, overwrite another owner's file, clobber a corrupt/unreadable file,
 *  or downgrade an existing trigger (terminal, steer-parked, absorption-bound,
 *  or already pending) back to bare `pending`. */
export function recordPending(
  sessionId: string,
  triggerId: string,
  createdAt: number,
  ownerLarkAppId: string,
  admission?: { verifiedAskContinuation?: boolean },
): void {
  try {
    ensureDir();
    withFileLockSync(getFilePath(sessionId), () => {
      const file = loadStrict(sessionId);
      if (file.ownerLarkAppId && file.ownerLarkAppId !== ownerLarkAppId) return;
      if (file.results[triggerId] !== undefined) {
        // Ownerless legacy file with an existing trigger: backfill ownership
        // without overwriting the existing result or moving latestTriggerId.
        if (!file.ownerLarkAppId && ownerLarkAppId) {
          file.ownerLarkAppId = ownerLarkAppId;
          save(sessionId, file);
        }
        return;
      }
      if (ownerLarkAppId) file.ownerLarkAppId = ownerLarkAppId;
      file.results[triggerId] = {
        status: 'pending',
        createdAt,
        ...(admission?.verifiedAskContinuation === true ? { verifiedAskContinuation: true as const } : {}),
      };
      file.latestTriggerId = triggerId;
      save(sessionId, file);
    });
  } catch (err) {
    logger.debug(`Failed to persist pending async trigger ${triggerId} for ${sessionId}: ${err}`);
  }
}

export interface AsyncTriggerSettledTransition {
  ownerLarkAppId: string;
  sessionId: string;
  triggerId: string;
  status: 'completed' | 'failed' | 'interrupted';
  settledAtMs: number;
  content?: string;
  errorCode?: string;
}

let settlementObserver: ((event: AsyncTriggerSettledTransition) => void) | undefined;

/**
 * Register a daemon-level read-only observer notified after a durable terminal
 * transition commits (outside the per-session file lock). Undefined by default
 * so pure storage tests have zero side effects.
 */
export function setAsyncTriggerSettlementObserver(
  observer: ((event: AsyncTriggerSettledTransition) => void) | undefined,
): void {
  settlementObserver = observer;
}

function isTerminalStatus(status: PersistedAsyncTriggerResult['status'] | undefined): boolean {
  return status === 'completed' || status === 'failed' || status === 'interrupted';
}

function notifyAsyncTriggerSettlement(event: AsyncTriggerSettledTransition | undefined): void {
  if (!event || !settlementObserver) return;
  try {
    settlementObserver(event);
  } catch {
    // Read-only observers must never perturb durable trigger persistence.
  }
}

/** Mark an async trigger completed with its captured final output.
 *  `ownerLarkAppId` is REQUIRED (see recordPending). `usage` optional per-turn tokens. */
export function recordCompleted(
  sessionId: string,
  triggerId: string,
  content: string,
  completedAt: number,
  ownerLarkAppId: string,
  usage?: PersistedAsyncTriggerResult['usage'],
): void {
  // Serialize with recordFailedStrict on the same per-session lock so a
  // completed proof and a dispatch_unknown failure can't interleave-clobber.
  // A completed proof can replace an ambiguous dispatch_unknown outcome.
  // An explicit worker failure or caller interrupt is already terminal; a
  // late transcript/fallback must not promote either to a successful result.
  // Best-effort (never throws on disk/corrupt/lock fault, aligned with
  // recordPending), yet fail-closed on owner mismatch and corrupt/unreadable
  // files via loadStrict so cross-owner or corrupt data is never clobbered.
  let transition: AsyncTriggerSettledTransition | undefined;
  try {
    ensureDir();
    withFileLockSync(getFilePath(sessionId), () => {
      const file = loadStrict(sessionId);
      if (file.ownerLarkAppId && file.ownerLarkAppId !== ownerLarkAppId) return;
      const prev = file.results[triggerId];
      assertWritableEntry(sessionId, triggerId, prev);
      // An acknowledged explicit interrupt is the caller-selected terminal
      // boundary. A late transcript final may have been emitted concurrently
      // with Ctrl+C, but must not rewrite the externally observed cancellation.
      if (prev?.status === 'interrupted'
        || (prev?.status === 'failed' && prev.reason === 'turn_terminal')) return;
      if (ownerLarkAppId) file.ownerLarkAppId = ownerLarkAppId;
      const wasTerminal = isTerminalStatus(prev?.status);
      file.results[triggerId] = {
        status: 'completed',
        createdAt: prev?.createdAt ?? completedAt,
        ...(prev?.verifiedAskContinuation ? { verifiedAskContinuation: true as const } : {}),
        completedAt,
        content,
        ...(usage ? { usage } : {}),
      };
      if (!file.latestTriggerId) file.latestTriggerId = triggerId;
      // Only notify once the terminal state is actually persisted.
      const saved = save(sessionId, file);
      if (saved && !wasTerminal && file.ownerLarkAppId) {
        transition = {
          ownerLarkAppId: file.ownerLarkAppId,
          sessionId,
          triggerId,
          status: 'completed',
          settledAtMs: completedAt,
          content,
        };
      }
    });
  } catch (err) {
    logger.debug(`Failed to persist completed async trigger ${triggerId} for ${sessionId}: ${err}`);
  }
  notifyAsyncTriggerSettlement(transition);
}

/** Settle only the worker-confirmed members, in the SAME write as the host
 * receipt. A cancellation, an independent final or a parked steer wins. */
function settleAbsorbedMembers(
  file: AsyncTriggerFile, sessionId: string, hostId: string, memberIds: string[] | undefined,
): AsyncTriggerSettledTransition[] {
  const host = file.results[hostId];
  if (!memberIds?.length || !gatewayMergedTurnsEnabled() || !file.ownerLarkAppId || host.status === 'pending') return [];
  const transitions: AsyncTriggerSettledTransition[] = [];
  const settled: string[] = [];
  for (const id of memberIds) {
    const member = file.results[id];
    // Boot may have visited a member before recovering the host's committed
    // answer. Only that successful completion supersedes dispatch_unknown.
    if (!isValidPersistedResult(member) || !canRecoverCompletion(member)
      || (member.status !== 'pending' && host.status !== 'completed')
      || member.absorbedTurnIds || id === hostId) continue;
    const createdAt = member.createdAt;
    file.results[id] = host.status === 'completed'
      ? { status: 'completed', createdAt, completedAt: host.completedAt, content: '', absorbedIntoTurnId: hostId }
      : host.status === 'interrupted' ? { status: 'interrupted', createdAt, interruptedAt: host.interruptedAt }
      : { status: 'failed', createdAt, failedAt: host.failedAt, errorCode: host.errorCode,
          reason: host.reason, terminalErrorCode: host.terminalErrorCode };
    settled.push(id);
    // As in repairPendingCompletion, a repaired terminal has already notified.
    if (member.status !== 'pending') continue;
    transitions.push({ sessionId, ownerLarkAppId: file.ownerLarkAppId, triggerId: id,
      status: host.status, settledAtMs: (host.completedAt ?? host.interruptedAt ?? host.failedAt)!,
      ...(host.status === 'completed' ? { content: '' } : { errorCode: host.terminalErrorCode ?? host.reason ?? host.status }) });
  }
  if (settled.length) host.absorbedTurnIds = settled;
  return transitions;
}

/** The worker sends the host terminal separately from final_output. Either
 * can reach persistence first. Freeze membership once, never infer it from
 * timestamps or from the presence of other pending requests. */
export function bindGatewayAbsorptionsStrict(
  sessionId: string, owner: string, hostId: string, memberIds: readonly string[],
  live?: ReadonlyMap<string, { status: string; createdAt: number }>,
): void {
  if (!gatewayMergedTurnsEnabled()) return;
  ensureDir();
  let transitions: AsyncTriggerSettledTransition[] = [];
  withFileLockSync(getFilePath(sessionId), () => {
    const file = loadStrict(sessionId);
    if (!owner || !hostId.startsWith('trg_')) return;
    if (!file.ownerLarkAppId && !Object.keys(file.results).length) file.ownerLarkAppId = owner;
    if (file.ownerLarkAppId !== owner) return;
    // recordPending is best-effort. Repair a missing row only from the
    // live session's exact trigger. Wall clocks can move backwards.
    const receipt = (id: string) => {
      const active = live?.get(id);
      if (file.results[id] === undefined && active?.status === 'pending' && Number.isFinite(active.createdAt)) {
        file.results[id] = { status: 'pending', createdAt: active.createdAt };
      }
      return file.results[id];
    };
    const host = receipt(hostId);
    if (!isValidPersistedResult(host) || host.absorbedIntoTurnId || host.steerParkedBy || host.absorbedTurnIds) return;
    const ids = [...new Set(memberIds)].filter(id => {
      if (id === hostId || !id.startsWith('trg_') || (live?.has(id) && live.get(id)?.status !== 'pending')) return false;
      const member = receipt(id);
      return isValidPersistedResult(member) && member.status === 'pending' && !member.steerParkedBy && !member.absorbedTurnIds;
    });
    if (!ids.length) return;
    if (!file.latestTriggerId) file.latestTriggerId = hostId;
    host.absorbedTurnIds = ids;
    transitions = settleAbsorbedMembers(file, sessionId, hostId, ids);
    saveStrict(sessionId, file);
  });
  transitions.forEach(notifyAsyncTriggerSettlement);
}

export function recordCompletedStrict(
  sessionId: string,
  triggerId: string,
  content: string,
  completedAt: number,
  ownerLarkAppId: string,
  usage?: PersistedAsyncTriggerResult['usage'],
): 'completed' | 'terminal' {
  // Serialize with recordFailedStrict on the same per-session lock so a
  // completed proof and a dispatch_unknown failure can't interleave-clobber.
  // A completed proof can replace an ambiguous dispatch_unknown outcome.
  // An explicit worker failure or caller interrupt is already terminal; a
  // late transcript/fallback must not promote either to a successful result.
  ensureDir();
  let transition: AsyncTriggerSettledTransition | undefined;
  let members: AsyncTriggerSettledTransition[] = [];
  const outcome = withFileLockSync(getFilePath(sessionId), () => {
    const file = loadStrict(sessionId);
    if (file.ownerLarkAppId && file.ownerLarkAppId !== ownerLarkAppId) throw new Error('async_trigger_owner_mismatch');
    if (ownerLarkAppId) file.ownerLarkAppId = ownerLarkAppId;
    const prev = file.results[triggerId];
    assertWritableEntry(sessionId, triggerId, prev);
    if ((prev?.absorbedIntoTurnId || (prev?.status === 'completed' && prev.absorbedTurnIds))
      && gatewayMergedTurnsEnabled()) return 'terminal' as const;
    // An acknowledged explicit interrupt is the caller-selected terminal
    // boundary. A late transcript final may have been emitted concurrently
    // with Ctrl+C, but must not rewrite the externally observed cancellation.
    if (prev?.status === 'interrupted'
      || (prev?.status === 'failed' && prev.reason === 'turn_terminal')) return 'terminal' as const;
    const wasTerminal = isTerminalStatus(prev?.status);
    file.results[triggerId] = {
      status: 'completed',
      createdAt: prev?.createdAt ?? completedAt,
      ...(prev?.verifiedAskContinuation ? { verifiedAskContinuation: true as const } : {}),
      completedAt,
      content,
      ...(usage ? { usage } : {}),
    };
    if (!file.latestTriggerId) file.latestTriggerId = triggerId;
    members = settleAbsorbedMembers(file, sessionId, triggerId, prev?.absorbedTurnIds);
    saveStrict(sessionId, file);
    if (!wasTerminal && file.ownerLarkAppId) {
      transition = {
        ownerLarkAppId: file.ownerLarkAppId,
        sessionId,
        triggerId,
        status: 'completed',
        settledAtMs: completedAt,
        content,
      };
    }
    return 'completed' as const;
  });
  notifyAsyncTriggerSettlement(transition);
  members.forEach(notifyAsyncTriggerSettlement);
  return outcome;
}

/** Repair the missing second write after a committed execution. The JSON
 * receipt has no attempt number, so the caller must prove a unique execution.
 * Recheck pending, steer ownership and bot identity inside the writer lock. */
export function canRecoverCompletion(result: PersistedAsyncTriggerResult): boolean {
  return (result.status === 'pending' && !result.steerParkedBy)
    || (result.status === 'failed' && result.reason === 'dispatch_unknown');
}

export function repairPendingCompletion(
  sessionId: string, triggerId: string, owner: string, createdAt: number, content: string,
): ReturnType<typeof lookup> {
  let transition: AsyncTriggerSettledTransition | undefined;
  let members: AsyncTriggerSettledTransition[] = [];
  const out = withFileLockSync(getFilePath(sessionId), () => {
    const file = loadStrict(sessionId);
    const result = file.results[triggerId];
    if (!owner || file.ownerLarkAppId !== owner || !isValidPersistedResult(result)) return undefined;
    if (result.createdAt === createdAt && canRecoverCompletion(result)) {
      const wasTerminal = isTerminalStatus(result.status);
      const completedAt = Date.now();
      file.results[triggerId] = {
        status: 'completed', createdAt, completedAt, content,
        ...(result.verifiedAskContinuation ? { verifiedAskContinuation: true as const } : {}),
      };
      members = settleAbsorbedMembers(file, sessionId, triggerId, result.absorbedTurnIds);
      saveStrict(sessionId, file);
      if (!wasTerminal) {
        transition = {
          ownerLarkAppId: owner,
          sessionId,
          triggerId,
          status: 'completed',
          settledAtMs: completedAt,
          content,
        };
      }
    }
    return { triggerId, ownerLarkAppId: owner, result: file.results[triggerId] };
  });
  notifyAsyncTriggerSettlement(transition);
  members.forEach(notifyAsyncTriggerSettlement);
  return out;
}

/** Park a PENDING steer-group member behind its immediate FIFO successor.
 *  Restart insurance for HTTP `options.steer` (codex-app native turn/steer):
 *  the live daemon fans the group's merged real final out in-memory; if it dies
 *  in the superseded→real-final window, this durable chain lets the next
 *  trigger-result poll resolve the parked turn by walking `steerParkedBy`.
 *
 *  Completed/failed is stronger evidence and always wins: a non-pending record
 *  is never overwritten. Best-effort save (same durability tier as
 *  recordPending); serialized under the per-session lock against
 *  recordCompleted/recordFailedStrict. */
export function recordSteerParked(
  sessionId: string,
  triggerId: string,
  successorTurnId: string,
  now: number,
  ownerLarkAppId: string,
): void {
  try {
    ensureDir();
    withFileLockSync(getFilePath(sessionId), () => {
      const file = loadStrict(sessionId);
      if (file.ownerLarkAppId && file.ownerLarkAppId !== ownerLarkAppId) return;
      const prev = file.results[triggerId];
      assertWritableEntry(sessionId, triggerId, prev);
      if (prev && prev.status !== 'pending') return;
      if (ownerLarkAppId) file.ownerLarkAppId = ownerLarkAppId;
      file.results[triggerId] = {
        status: 'pending',
        createdAt: prev?.createdAt ?? now,
        steerParkedBy: successorTurnId,
      };
      save(sessionId, file);
    });
  } catch (err) {
    logger.debug(`Failed to persist steer-parked async trigger ${triggerId} for ${sessionId}: ${err}`);
  }
}

export type SupersedePendingTriggerOutcome =
  | 'superseded'
  | 'already_superseded'
  | 'predecessor_steer_parked'
  | 'predecessor_not_pending'
  | 'successor_not_completed';

/**
 * Terminalize one exact pending trigger only when one exact successor trigger in
 * the same session is durably completed. The caller owns proof of the external
 * causal link (for example a handoff receipt's predecessorReceiptFile); this
 * store deliberately never infers causality from timestamps or trigger order.
 * Later authoritative worker completion or terminal failure may replace this
 * marker through the normal completed-wins persistence contract.
 */
export function supersedePendingTriggerByCompletedSuccessorStrict(
  sessionId: string,
  predecessorTriggerId: string,
  successorTriggerId: string,
  supersededAt: number,
  ownerLarkAppId: string,
): SupersedePendingTriggerOutcome {
  if (!ownerLarkAppId) throw new Error('supersedePendingTriggerByCompletedSuccessorStrict requires ownerLarkAppId');
  if (!predecessorTriggerId || !successorTriggerId || predecessorTriggerId === successorTriggerId) {
    throw new Error('supersedePendingTriggerByCompletedSuccessorStrict requires distinct trigger ids');
  }
  ensureDir();
  let transition: AsyncTriggerSettledTransition | undefined;
  const outcome = withFileLockSync(getFilePath(sessionId), () => {
    const file = loadStrict(sessionId);
    if (file.ownerLarkAppId && file.ownerLarkAppId !== ownerLarkAppId) {
      throw new Error(`supersedePendingTriggerByCompletedSuccessorStrict owner mismatch: file owned by ${file.ownerLarkAppId}, caller ${ownerLarkAppId}`);
    }
    const predecessor = file.results[predecessorTriggerId];
    const successor = file.results[successorTriggerId];
    assertWritableEntry(sessionId, predecessorTriggerId, predecessor);
    if (!isValidPersistedResult(successor) || successor.status !== 'completed') return 'successor_not_completed' as const;
    if (predecessor?.status === 'failed'
      && predecessor.reason === 'turn_terminal'
      && predecessor.terminalErrorCode === `superseded_by_completed_successor:${successorTriggerId}`) {
      return 'already_superseded' as const;
    }
    // Steer owns the parked member's final result, including after a restart.
    if (predecessor?.status === 'pending' && predecessor.steerParkedBy) {
      return 'predecessor_steer_parked' as const;
    }
    const replaceableAmbiguousFailure = predecessor?.status === 'failed'
      && predecessor.reason === 'dispatch_unknown';
    if (predecessor?.status !== 'pending' && !replaceableAmbiguousFailure) return 'predecessor_not_pending' as const;
    const errorCode = `superseded_by_completed_successor:${successorTriggerId}`;
    file.ownerLarkAppId = ownerLarkAppId;
    file.results[predecessorTriggerId] = {
      status: 'failed',
      createdAt: predecessor.createdAt,
      failedAt: supersededAt,
      errorCode: 'trigger_failed',
      reason: 'turn_terminal',
      terminalErrorCode: errorCode,
    };
    saveStrict(sessionId, file);
    if (predecessor.status === 'pending') {
      transition = {
        ownerLarkAppId,
        sessionId,
        triggerId: predecessorTriggerId,
        status: 'failed',
        settledAtMs: supersededAt,
        errorCode,
      };
    }
    return 'superseded' as const;
  });
  notifyAsyncTriggerSettlement(transition);
  return outcome;
}

/**
 * Record a durable `failed` async outcome (STRICT). This is the authoritative
 * terminal state the idempotency reconcile/barrier writes for a
 * `dispatch_unknown` turn — an at-most-once ambiguous crash that must NOT be
 * re-run. Unlike recordPending/recordCompleted's best-effort save, this:
 *   - takes the per-session cross-process lock (serialized with recordCompleted),
 *   - writes crash-durable (fsync temp + rename), and
 *   - THROWS on any I/O error (the caller must treat a failed persist as a hard
 *     failure — the whole point is that this evidence is authoritative).
 *
 * Completed-wins invariant: if a `completed` result is ALREADY on disk for this
 * triggerId, this is a no-op and returns `already_completed` (the turn finished;
 * the stronger proof stands). We deliberately do NOT make `failed` irreversible —
 * a completed arriving later still wins via recordCompleted (same lock).
 *
 * Returns a discriminated in-lock outcome so a caller that races a late completion
 * reacts to what ACTUALLY happened under the lock (no TOCTOU): `already_completed`
 * = a completed was on disk, nothing written, the caller must resolve completed;
 * `written_failed` = the durable failed was written (codex #818 P1-8 race).
 */
export type RecordFailedStrictOutcome = 'written_failed' | 'already_completed';
export function recordFailedStrict(
  sessionId: string,
  triggerId: string,
  failedAt: number,
  ownerLarkAppId: string,
  reason: 'dispatch_unknown' = 'dispatch_unknown',
): RecordFailedStrictOutcome {
  if (!ownerLarkAppId) throw new Error('recordFailedStrict requires ownerLarkAppId');
  ensureDir();
  let transition: AsyncTriggerSettledTransition | undefined;
  const outcome = withFileLockSync(getFilePath(sessionId), () => {
    const file = loadStrict(sessionId); // ONLY ENOENT is empty; corrupt/EIO throws
    // Owner proof: never overwrite another bot's file (a hash/path mixup or a
    // cross-bot mistake must fail-closed, not clobber their evidence).
    if (file.ownerLarkAppId && file.ownerLarkAppId !== ownerLarkAppId) {
      throw new Error(`recordFailedStrict owner mismatch: file owned by ${file.ownerLarkAppId}, caller ${ownerLarkAppId}`);
    }
    const prev = file.results[triggerId];
    assertWritableEntry(sessionId, triggerId, prev);
    if (prev?.status === 'completed') return 'already_completed' as const; // completed is stronger — keep it
    if (prev?.status === 'interrupted') return 'written_failed' as const;
    // An explicit worker terminal is stronger than a later worker-exit
    // `dispatch_unknown`; keep the precise failure while reporting terminal
    // convergence to the caller.
    if (prev?.status === 'failed' && prev.reason === 'turn_terminal') return 'written_failed' as const;
    const alreadyFailed = prev?.status === 'failed';
    file.ownerLarkAppId = ownerLarkAppId;
    file.results[triggerId] = {
      status: 'failed',
      createdAt: prev?.createdAt ?? failedAt,
      failedAt,
      errorCode: 'no_output',
      reason,
      // A worker exit can precede recovery of a committed host answer.
      // Preserve only the exact membership recorded before the crash.
      ...(prev?.absorbedTurnIds && gatewayMergedTurnsEnabled() && isValidPersistedResult(prev)
        ? { absorbedTurnIds: prev.absorbedTurnIds } : {}),
    };
    if (!file.latestTriggerId) file.latestTriggerId = triggerId;
    saveStrict(sessionId, file); // durable + throws
    if (!alreadyFailed) {
      transition = {
        ownerLarkAppId,
        sessionId,
        triggerId,
        status: 'failed',
        settledAtMs: failedAt,
        errorCode: reason,
      };
    }
    return 'written_failed' as const;
  });
  notifyAsyncTriggerSettlement(transition);
  return outcome;
}

/** Persist an explicit failed/ambiguous worker terminal for an async trigger.
 * Uses the same owner-proofed, durable, completed-wins transaction as
 * recordFailedStrict, while retaining the structured terminal code so polling
 * returns an immediate provider failure rather than a generic no-output state. */
export function recordTerminalFailureStrict(
  sessionId: string,
  triggerId: string,
  failedAt: number,
  ownerLarkAppId: string,
  terminalErrorCode: string,
): RecordFailedStrictOutcome {
  if (!ownerLarkAppId) throw new Error('recordTerminalFailureStrict requires ownerLarkAppId');
  if (!terminalErrorCode) throw new Error('recordTerminalFailureStrict requires terminalErrorCode');
  ensureDir();
  let transition: AsyncTriggerSettledTransition | undefined;
  let members: AsyncTriggerSettledTransition[] = [];
  const outcome = withFileLockSync(getFilePath(sessionId), () => {
    const file = loadStrict(sessionId);
    if (file.ownerLarkAppId && file.ownerLarkAppId !== ownerLarkAppId) {
      throw new Error(`recordTerminalFailureStrict owner mismatch: file owned by ${file.ownerLarkAppId}, caller ${ownerLarkAppId}`);
    }
    const prev = file.results[triggerId];
    assertWritableEntry(sessionId, triggerId, prev);
    if (prev?.status === 'completed') return 'already_completed' as const;
    if (prev?.status === 'interrupted') return 'written_failed' as const;
    const alreadyFailed = prev?.status === 'failed';
    file.ownerLarkAppId = ownerLarkAppId;
    file.results[triggerId] = {
      status: 'failed',
      createdAt: prev?.createdAt ?? failedAt,
      failedAt,
      errorCode: 'trigger_failed',
      reason: 'turn_terminal',
      terminalErrorCode,
    };
    if (!file.latestTriggerId) file.latestTriggerId = triggerId;
    // A failure notice may already have settled the members. The ordered
    // terminal can refine its code without losing the committed group that
    // the live session still needs to retire.
    if (alreadyFailed && prev.reason === 'turn_terminal' && prev.absorbedTurnIds?.length
      && gatewayMergedTurnsEnabled()) {
      file.results[triggerId].absorbedTurnIds = prev.absorbedTurnIds;
    } else {
      members = settleAbsorbedMembers(file, sessionId, triggerId, prev?.absorbedTurnIds);
    }
    saveStrict(sessionId, file);
    if (!alreadyFailed) {
      transition = {
        ownerLarkAppId,
        sessionId,
        triggerId,
        status: 'failed',
        settledAtMs: failedAt,
        errorCode: terminalErrorCode,
      };
    }
    return 'written_failed' as const;
  });
  notifyAsyncTriggerSettlement(transition);
  members.forEach(notifyAsyncTriggerSettlement);
  return outcome;
}

/** Hand off a committed capacity rejection without inventing an async trigger
 * for an ordinary IM input or overwriting a stronger native terminal. The
 * pending check and write share the result lock, so a concurrent completion,
 * interruption or worker failure cannot be replaced between read and write. */
export function settlePendingCapacityTrigger(
  sessionId: string, triggerId: string, failedAt: number, ownerLarkAppId: string, terminalErrorCode: string,
): void {
  if (!ownerLarkAppId || !terminalErrorCode) throw new Error('capacity terminal requires owner and reason');
  ensureDir();
  let transition: AsyncTriggerSettledTransition | undefined;
  withFileLockSync(getFilePath(sessionId), () => {
    const file = loadStrict(sessionId);
    if (file.ownerLarkAppId && file.ownerLarkAppId !== ownerLarkAppId) throw new Error('capacity terminal async owner mismatch');
    const prev = file.results[triggerId];
    if (prev === undefined) return;
    if (!isValidPersistedResult(prev)) throw new Error('capacity terminal async result is corrupt');
    if (file.ownerLarkAppId !== ownerLarkAppId) throw new Error('capacity terminal async owner missing');
    if (prev.status !== 'pending') return;
    file.results[triggerId] = { status: 'failed', createdAt: prev.createdAt, failedAt,
      errorCode: 'trigger_failed', reason: 'turn_terminal', terminalErrorCode };
    saveStrict(sessionId, file);
    transition = {
      ownerLarkAppId,
      sessionId,
      triggerId,
      status: 'failed',
      settledAtMs: failedAt,
      errorCode: terminalErrorCode,
    };
  });
  notifyAsyncTriggerSettlement(transition);
}

/** Persist a user-requested interrupt after the worker has positively confirmed
 * it matched and delivered Ctrl+C to the exact live turn. Completion remains
 * stronger evidence: an already captured final is never replaced. */
export function recordInterruptedStrict(
  sessionId: string,
  triggerId: string,
  interruptedAt: number,
  ownerLarkAppId: string,
): RecordFailedStrictOutcome {
  if (!ownerLarkAppId) throw new Error('recordInterruptedStrict requires ownerLarkAppId');
  ensureDir();
  let transition: AsyncTriggerSettledTransition | undefined;
  let members: AsyncTriggerSettledTransition[] = [];
  const outcome = withFileLockSync(getFilePath(sessionId), () => {
    const file = loadStrict(sessionId);
    if (file.ownerLarkAppId && file.ownerLarkAppId !== ownerLarkAppId) {
      throw new Error(`recordInterruptedStrict owner mismatch: file owned by ${file.ownerLarkAppId}, caller ${ownerLarkAppId}`);
    }
    const prev = file.results[triggerId];
    assertWritableEntry(sessionId, triggerId, prev);
    if (prev?.status === 'completed') return 'already_completed' as const;
    if (prev?.status === 'interrupted') return 'written_failed' as const;
    const wasTerminal = isTerminalStatus(prev?.status);
    file.ownerLarkAppId = ownerLarkAppId;
    file.results[triggerId] = {
      status: 'interrupted',
      createdAt: prev?.createdAt ?? interruptedAt,
      interruptedAt,
    };
    if (!file.latestTriggerId) file.latestTriggerId = triggerId;
    members = settleAbsorbedMembers(file, sessionId, triggerId, prev?.absorbedTurnIds);
    saveStrict(sessionId, file);
    if (!wasTerminal) {
      transition = {
        ownerLarkAppId,
        sessionId,
        triggerId,
        status: 'interrupted',
        settledAtMs: interruptedAt,
        errorCode: 'interrupted',
      };
    }
    return 'written_failed' as const;
  });
  notifyAsyncTriggerSettlement(transition);
  members.forEach(notifyAsyncTriggerSettlement);
  return outcome;
}

/** Look up a persisted result. With no triggerId, resolves the latest recorded
 *  one (mirrors the in-memory latestAsyncTriggerId semantics). Returns the
 *  stamped `ownerLarkAppId` (if any) so the caller can enforce cross-bot
 *  isolation before trusting the result. */
export function lookup(sessionId: string, triggerId?: string): {
  triggerId: string;
  result: PersistedAsyncTriggerResult;
  ownerLarkAppId?: string;
} | undefined {
  const file = load(sessionId);
  const resolved = triggerId || file.latestTriggerId;
  if (!resolved) return undefined;
  const result = file.results[resolved];
  if (!result) return undefined;
  return { triggerId: resolved, result, ownerLarkAppId: file.ownerLarkAppId };
}

/** Read the settled group from one owned snapshot. A later provider terminal
 * may refine the host's failure code after members have already settled. */
export function settledGatewayGroup(sessionId: string, owner: string, hostId: string): Array<[string, PersistedAsyncTriggerResult]> {
  if (!owner || !gatewayMergedTurnsEnabled()) return [];
  const file = load(sessionId);
  const host = file.results[hostId];
  if (file.ownerLarkAppId !== owner || !isValidPersistedResult(host) || !host.absorbedTurnIds?.length
    || host.status === 'pending' || host.reason === 'dispatch_unknown') return [];
  const group: Array<[string, PersistedAsyncTriggerResult]> = [[hostId, host]];
  for (const id of host.absorbedTurnIds) {
    const member = file.results[id];
    if (!isValidPersistedResult(member) || member.status !== host.status || member.reason === 'dispatch_unknown') continue;
    if (member.status === 'completed' && (member.absorbedIntoTurnId !== hostId || member.completedAt !== host.completedAt)) continue;
    group.push([id, member]);
  }
  return group;
}

/** The gateway may need the answer if the host loses delivery permission.
 * Read both receipts from one owned snapshot. Never follow a chain or a
 * one-sided/stale pointer to another task. */
export function lookupGatewayAbsorption(sessionId: string, owner: string, triggerId: string):
  { absorbedIntoTurnId: string; output: { content: string } } | undefined {
  if (!gatewayMergedTurnsEnabled()) return;
  const file = load(sessionId);
  const member = file.results[triggerId];
  if (!owner || file.ownerLarkAppId !== owner || !isValidPersistedResult(member)
    || !member.absorbedIntoTurnId || member.absorbedIntoTurnId === triggerId) return;
  const host = file.results[member.absorbedIntoTurnId];
  if (!isValidPersistedResult(host) || host.status !== 'completed' || !host.absorbedTurnIds?.includes(triggerId)
    || host.completedAt !== member.completedAt || typeof host.content !== 'string') return;
  return { absorbedIntoTurnId: member.absorbedIntoTurnId, output: { content: host.content } };
}

/** True when the session's async-trigger file owned by `ownerLarkAppId`
 *  contains at least one trigger record other than `excludeTriggerId`.
 *
 *  Uses the STRICT loader: a present-but-unreadable file (EIO/EACCES/EISDIR,
 *  e.g. the path was replaced by a directory), corrupt JSON or invalid shape
 *  THROWS instead of folding into "no sibling". Boot reconcile calls this while
 *  deciding whether a failed FRESH lease may quarantine+close a shared virtual
 *  session; a soft read here would turn a transient second-read fault into
 *  "no other owned turn" and wrongly close a session that still holds a
 *  completed sibling (R11 adversarial finding 2, #4415). The caller's
 *  phase-2 catch routes the throw into the fail-closed reconcile path. */
export function hasOtherOwnedTrigger(
  sessionId: string,
  excludeTriggerId: string,
  ownerLarkAppId: string,
): boolean {
  if (!ownerLarkAppId) return false;
  const file = loadStrict(sessionId); // ENOENT → empty; unreadable/corrupt → throws
  if (file.ownerLarkAppId !== ownerLarkAppId) return false;
  return Object.keys(file.results).some(id => id !== excludeTriggerId);
}

/** STRICT variant of `lookup`: ONLY a genuinely absent file (ENOENT) or an
 *  absent trigger id yields `undefined`. A present-but-unreadable file
 *  (EIO/EACCES), corrupt JSON, or invalid shape THROWS. Use this wherever a
 *  soft "no record" would be misread as "no terminal outcome" and drive a
 *  fail-OPEN action — e.g. the codex-app recovery fence, which must NOT replay a
 *  keyed turn just because its durable `failed(dispatch_unknown)` proof happens
 *  to be transiently unreadable (the soft `load()` folds that into `{}` and the
 *  accepted ledger entry would re-enter the recovery snapshot). Fail-closed:
 *  the caller aborts the fork and retries at the next seam. */
export function lookupStrict(sessionId: string, triggerId?: string): {
  triggerId: string;
  result: PersistedAsyncTriggerResult;
  ownerLarkAppId?: string;
} | undefined {
  const file = loadStrict(sessionId); // ENOENT → empty; present-but-unreadable/corrupt/bad-shape → throws
  const resolved = triggerId || file.latestTriggerId;
  if (!resolved) return undefined;
  const result = file.results[resolved];
  if (result === undefined) return undefined; // plain-object file with no such trigger → genuine absent
  // Present BUT malformed (null / non-object / invalid status) is NOT "absent":
  // reading it as "no terminal" would fail-open and replay. Fail-closed → throw.
  if (!isValidPersistedResult(result)) {
    throw new Error(`corrupt async-trigger result (invalid shape) for ${sessionId}/${resolved}`);
  }
  return { triggerId: resolved, result, ownerLarkAppId: file.ownerLarkAppId };
}

/** The latest result of an owned session whose async turns are all terminal.
 *  Check the full file because a daemon restart drops the in-memory queue, and
 *  an older pending turn can coexist with a newer failed one. */
export function lookupLatestSettledResultStrict(sessionId: string, ownerLarkAppId: string): {
  triggerId: string;
  result: PersistedAsyncTriggerResult;
} | undefined {
  const file = loadStrict(sessionId);
  const triggerId = file.latestTriggerId;
  if (!ownerLarkAppId || file.ownerLarkAppId !== ownerLarkAppId || !triggerId) return undefined;
  const result = file.results[triggerId];
  if (!isValidPersistedResult(result)
    || !Object.values(file.results).every(value => isValidPersistedResult(value) && value.status !== 'pending')) {
    return undefined;
  }
  return { triggerId, result };
}

/** Walk a durable steer-park chain (T1→T2→…→Tn) from `firstSuccessorTurnId`
 *  to the first TERMINAL successor. Returns undefined when the chain is absent,
 *  ends in a pending record without a pointer, or a hop is missing — the caller
 *  then keeps reporting `running` (the group's real final may simply not be on
 *  disk yet).
 *
 *  No hop COUNT limit: a legitimate steer group can have arbitrarily many
 *  members, and capping the restart-insurance walk would strand early members
 *  (running until session close) only when the daemon restarted mid-group.
 *  Termination is guaranteed instead by a VISITED set: FIFO successors are
 *  always distinct later turns, so a revisit can only come from a corrupt
 *  on-disk cycle, which fails closed (undefined → stay running, never loop). */
export function followSteerParkedChain(
  sessionId: string,
  firstSuccessorTurnId: string,
  read: typeof lookup = lookup,
): {
  triggerId: string;
  result: PersistedAsyncTriggerResult;
  ownerLarkAppId?: string;
} | undefined {
  const visited = new Set<string>();
  let next: string | undefined = firstSuccessorTurnId;
  while (next !== undefined) {
    if (visited.has(next)) return undefined;
    visited.add(next);
    const hit = read(sessionId, next);
    if (!hit) return undefined;
    if (hit.result.status === 'completed' || hit.result.status === 'failed' || hit.result.status === 'interrupted') return hit;
    next = hit.result.steerParkedBy;
  }
  return undefined;
}
