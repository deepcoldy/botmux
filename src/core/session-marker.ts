import { isOpenCodeService, matchesOpenCodeService } from './opencode2-service-origin.js';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { readManagedOriginCapability } from './managed-origin-capability.js';
import { isValidMarkerIdentityTurnId } from './turn-id-shape.js';
import {
  isLinuxZombie,
  readProcessStartIdentity,
} from '../utils/process-identity.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { procStatFieldsAfterComm } from '../utils/proc-stat.js';
import {
  DARWIN_SZOMB,
  darwinReadLiveProcessBsdInfo,
  darwinReadParentPid,
} from '../utils/darwin-libproc.js';
import { logger } from '../utils/logger.js';
import { findActiveSessionIdsByCliSessionId, readSessionRowCopiesAcrossStores } from '../services/session-store.js';
import type { TrustedCaller } from '../types.js';
import type { LinkRefMode } from '../services/link-ref-types.js';

export {
  readLinuxBootIdentity,
  readProcessStartIdentity,
} from '../utils/process-identity.js';

export interface AntigravityReconcileHint {
  textSha256: string;
  sampledTranscriptPath?: string;
  minByteOffset?: number;
  skipPriorMatches?: number;
}

export interface QueuedTypeAheadTurn {
  turnId: string;
  /** The CLI consumed this input; queue admission alone is insufficient. */
  inputConsumed?: true;
  /** Structural proof (Claude mid-turn `attachment(queued_command)`) that this
   *  input folded into `(absorbedIntoTurnId, absorbedIntoDispatchAttempt)`
   *  rather than starting an independent turn. Valid only with `inputConsumed: true`. */
  absorbedIntoTurnId?: string;
  absorbedIntoDispatchAttempt?: number;
  dispatchAttempt?: number;
  linkRefMode?: Exclude<LinkRefMode, 'disabled'>;
  trustedCaller?: TrustedCaller;
  trustedController?: TrustedCaller;
  antigravityReconcileHint?: AntigravityReconcileHint;
}

export interface SettledAbsorbedTurn {
  turnId: string;
  dispatchAttempt?: number;
  hostTurnId: string;
  hostDispatchAttempt?: number;
}

export interface AncestorSessionContext {
  sessionId: string;
  turnId?: string;
  /** Execution principal's original turn when a newer envelope overtakes the
   *  worker but preserves the in-flight principal; otherwise absent/equal. */
  identityTurnId?: string;
  dispatchAttempt?: number;
  linkRefMode?: Exclude<LinkRefMode, 'disabled'>;
  trustedCaller?: TrustedCaller;
  trustedController?: TrustedCaller;
  queuedTurnId?: string;
  queuedTurns?: QueuedTypeAheadTurn[];
  settledAbsorbedTurns?: SettledAbsorbedTurn[];
  steerPromotedTurn?: boolean;
  /** Set only when an absorbed-but-not-settled follow-up was promoted. This
   *  preserves exact replay identity for its previous host, never for ordinary
   *  unconsumed successor turns. */
  promotedAbsorbedTurn?: true;
  promotedFromTurnId?: string;
  promotedFromDispatchAttempt?: number;
  antigravityReconcileHint?: AntigravityReconcileHint;
}

interface IdentityBoundSessionMarker extends AncestorSessionContext {
  procStart?: string;
  capability?: string;
}

export interface AncestorSessionMarkerContext extends AncestorSessionContext {
  markerPid?: number;
}

export interface AuthenticatedAncestorSessionContext extends AncestorSessionContext {
  capability?: string;
  markerPid: number;
  procStart: string;
}

export class SessionMarkerAuthenticationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionMarkerAuthenticationError';
  }
}

function systemPsBin(): string | undefined {
  for (const candidate of ['/usr/bin/ps', '/bin/ps']) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function readParentPid(pid: number): number | undefined {
  if (process.platform === 'linux') {
    try {
      const fields = procStatFieldsAfterComm(readFileSync(`/proc/${pid}/stat`, 'utf8'));
      if (!fields) return undefined;
      const parent = Number(fields[1]);
      return Number.isSafeInteger(parent) && parent > 0 ? parent : undefined;
    } catch { return undefined; }
  }
  if (process.platform === 'darwin') {
    const parent = darwinReadParentPid(pid, { allowNodeBridge: false });
    if (parent !== undefined) return parent;
  }
  const ps = systemPsBin();
  if (ps) {
    try {
      const out = execFileSync(ps, ['-o', 'ppid=', '-p', String(pid)], {
        encoding: 'utf-8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
        env: { PATH: '/usr/bin:/bin', LANG: 'C' },
      }).trim();
      const parent = Number(out);
      if (Number.isSafeInteger(parent) && parent > 0) return parent;
    } catch {
      // Fall through to Darwin libproc bridge when setuid /bin/ps fails (e.g. sandbox-exec EPERM).
    }
  }
  if (process.platform === 'darwin') {
    return darwinReadParentPid(pid, { allowNodeBridge: true });
  }
  return undefined;
}

function parseDispatchAttempt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

/** Validate mid-turn absorption metadata on one queued type-ahead entry.
 *  Fail-closed: requires a valid `turnId`, `inputConsumed === true`, a valid
 *  distinct host turn id, valid (or absent/null) `dispatchAttempt`, and an
 *  atomic `absorbedIntoDispatchAttempt` when present. */
export function parseAbsorbedHostBinding(
  raw: Record<string, unknown> | null | undefined,
  turnId: string,
): { absorbedIntoTurnId: string; absorbedIntoDispatchAttempt?: number } | undefined {
  if (!raw || raw.inputConsumed !== true) return undefined;
  if (!isValidMarkerIdentityTurnId(turnId)) return undefined;
  if (!isValidMarkerIdentityTurnId(raw.absorbedIntoTurnId)) return undefined;
  if (raw.absorbedIntoTurnId === turnId) return undefined;
  if ('dispatchAttempt' in raw && raw.dispatchAttempt !== undefined && raw.dispatchAttempt !== null
    && parseDispatchAttempt(raw.dispatchAttempt) === undefined) {
    return undefined;
  }
  const hasAttemptField = 'absorbedIntoDispatchAttempt' in raw && raw.absorbedIntoDispatchAttempt !== undefined;
  const hostAttempt = parseDispatchAttempt(raw.absorbedIntoDispatchAttempt);
  if (hasAttemptField && hostAttempt === undefined) return undefined;
  return {
    absorbedIntoTurnId: raw.absorbedIntoTurnId,
    ...(hostAttempt !== undefined ? { absorbedIntoDispatchAttempt: hostAttempt } : {}),
  };
}

/** Parse and deduplicate settled absorbed turn records persisted on the PID marker. */
export function parseSettledAbsorbedTurns(value: unknown): SettledAbsorbedTurn[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const deduped = new Map<string, SettledAbsorbedTurn>();
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (!isValidMarkerIdentityTurnId(rec.turnId) || !isValidMarkerIdentityTurnId(rec.hostTurnId)) continue;
    if (rec.turnId === rec.hostTurnId) continue;
    const hasAttempt = 'dispatchAttempt' in rec && rec.dispatchAttempt !== undefined;
    const attempt = parseDispatchAttempt(rec.dispatchAttempt);
    if (hasAttempt && attempt === undefined) continue;
    const hasHostAttempt = 'hostDispatchAttempt' in rec && rec.hostDispatchAttempt !== undefined;
    const hostAttempt = parseDispatchAttempt(rec.hostDispatchAttempt);
    if (hasHostAttempt && hostAttempt === undefined) continue;
    const key = `${rec.turnId}\0${attempt ?? ''}`;
    deduped.delete(key);
    deduped.set(key, {
      turnId: rec.turnId,
      ...(attempt !== undefined ? { dispatchAttempt: attempt } : {}),
      hostTurnId: rec.hostTurnId,
      ...(hostAttempt !== undefined ? { hostDispatchAttempt: hostAttempt } : {}),
    });
  }
  if (deduped.size === 0) return undefined;
  // These are live tombstones, not merely historical diagnostics. Truncating
  // them before the worker has pruned its in-memory queue requeues the omitted
  // turns. Terminal cleanup, rather than a size cap, bounds their lifetime;
  // the settled set never exceeds the absorbed queue it replaces.
  return [...deduped.values()];
}

function mergeSettledAbsorbedTurns(
  existing: readonly SettledAbsorbedTurn[] | undefined,
  added: readonly SettledAbsorbedTurn[],
): SettledAbsorbedTurn[] | undefined {
  if ((!existing || existing.length === 0) && added.length === 0) return undefined;
  return parseSettledAbsorbedTurns([...(existing ?? []), ...added]);
}

function parseAntigravityReconcileHint(value: unknown): AntigravityReconcileHint | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const hint = value as Record<string, unknown>;
  if (typeof hint.textSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(hint.textSha256)) return undefined;
  const sampledTranscriptPath = typeof hint.sampledTranscriptPath === 'string'
    && hint.sampledTranscriptPath.length > 0 && hint.sampledTranscriptPath.length <= 4096
    ? hint.sampledTranscriptPath : undefined;
  const minByteOffset = typeof hint.minByteOffset === 'number'
    && Number.isSafeInteger(hint.minByteOffset) && hint.minByteOffset >= 0
    ? hint.minByteOffset : undefined;
  const skipPriorMatches = typeof hint.skipPriorMatches === 'number'
    && Number.isSafeInteger(hint.skipPriorMatches) && hint.skipPriorMatches >= 0
    ? hint.skipPriorMatches : undefined;
  // Optional fields are atomic with the hash: dropping an invalid offset but
  // retaining the hash would re-open matching from byte zero and could assign
  // an older identical USER_INPUT to a different scheduled turn.
  if ('sampledTranscriptPath' in hint && sampledTranscriptPath === undefined) return undefined;
  if ('minByteOffset' in hint && minByteOffset === undefined) return undefined;
  if ('skipPriorMatches' in hint && skipPriorMatches === undefined) return undefined;
  return {
    textSha256: hint.textSha256,
    ...(sampledTranscriptPath ? { sampledTranscriptPath } : {}),
    ...(minByteOffset !== undefined ? { minByteOffset } : {}),
    ...(skipPriorMatches !== undefined && skipPriorMatches > 0 ? { skipPriorMatches } : {}),
  };
}

function parseIdentityBoundSessionMarker(raw: string): IdentityBoundSessionMarker {
  const text = raw.trim();
  if (!text.startsWith('{')) return { sessionId: text };
  try {
    const parsed = JSON.parse(text) as {
      sessionId?: unknown;
      turnId?: unknown;
      identityTurnId?: unknown;
      dispatchAttempt?: unknown;
      linkRefMode?: unknown;
      trustedCaller?: unknown;
      trustedController?: unknown;
      procStart?: unknown;
      queuedTurnId?: unknown;
      queuedTurns?: unknown;
      settledAbsorbedTurns?: unknown;
      steerPromotedTurn?: unknown;
      promotedAbsorbedTurn?: unknown;
      promotedFromTurnId?: unknown;
      promotedFromDispatchAttempt?: unknown;
      capability?: unknown;
      antigravityReconcileHint?: unknown;
    };
    const dispatchAttempt = parseDispatchAttempt(parsed.dispatchAttempt);
    const linkRefMode = parsed.linkRefMode === 'observe' || parsed.linkRefMode === 'enabled'
      ? parsed.linkRefMode
      : undefined;
    const queuedTurns = Array.isArray(parsed.queuedTurns)
      ? parsed.queuedTurns
          .filter((t: any) => typeof t?.turnId === 'string' && t.turnId)
          .map((t: any) => {
            const turnId = String(t.turnId);
            const attempt = parseDispatchAttempt(t.dispatchAttempt);
            const reconcileHint = parseAntigravityReconcileHint(t.antigravityReconcileHint);
            const absorbed = parseAbsorbedHostBinding(t, turnId);
            return {
              turnId,
              ...(t.inputConsumed === true ? { inputConsumed: true as const } : {}),
              ...(absorbed ?? {}),
              ...(attempt !== undefined ? { dispatchAttempt: attempt } : {}),
              ...(t.linkRefMode === 'observe' || t.linkRefMode === 'enabled'
                ? { linkRefMode: t.linkRefMode }
                : {}),
              ...(t.trustedCaller && typeof t.trustedCaller === 'object' ? { trustedCaller: t.trustedCaller } : {}),
              ...(t.trustedController && typeof t.trustedController === 'object' ? { trustedController: t.trustedController } : {}),
              ...(reconcileHint ? { antigravityReconcileHint: reconcileHint } : {}),
            };
          })
      : undefined;
    const settledAbsorbedTurns = parseSettledAbsorbedTurns(parsed.settledAbsorbedTurns);
    const queuedTurnId = typeof parsed.queuedTurnId === 'string' && parsed.queuedTurnId
      ? parsed.queuedTurnId
      : (queuedTurns && queuedTurns.length > 0 ? queuedTurns[0].turnId : undefined);
    const reconcileHint = parseAntigravityReconcileHint(parsed.antigravityReconcileHint);
    const promotedFromTurnId = typeof parsed.promotedFromTurnId === 'string'
      && isValidMarkerIdentityTurnId(parsed.promotedFromTurnId)
      ? parsed.promotedFromTurnId
      : undefined;
    const promotedFromDispatchAttempt = parseDispatchAttempt(parsed.promotedFromDispatchAttempt);
    const promotedAbsorbed = parsed.promotedAbsorbedTurn === true && promotedFromTurnId
      && promotedFromTurnId !== parsed.turnId;
    return {
      sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : '',
      ...(typeof parsed.turnId === 'string' && parsed.turnId ? { turnId: parsed.turnId } : {}),
      ...(isValidMarkerIdentityTurnId(parsed.identityTurnId)
        ? { identityTurnId: parsed.identityTurnId }
        : {}),
      ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
      ...(linkRefMode ? { linkRefMode } : {}),
      ...(parsed.trustedCaller && typeof parsed.trustedCaller === 'object' ? { trustedCaller: parsed.trustedCaller } : {}),
      ...(parsed.trustedController && typeof parsed.trustedController === 'object' ? { trustedController: parsed.trustedController } : {}),
      ...(typeof parsed.procStart === 'string' ? { procStart: parsed.procStart } : {}),
      ...(queuedTurnId ? { queuedTurnId } : {}),
      ...(queuedTurns && queuedTurns.length > 0 ? { queuedTurns } : {}),
      ...(settledAbsorbedTurns && settledAbsorbedTurns.length > 0 ? { settledAbsorbedTurns } : {}),
      ...(parsed.steerPromotedTurn === true ? { steerPromotedTurn: true } : {}),
      ...(promotedFromTurnId && promotedFromTurnId !== parsed.turnId ? {
        promotedFromTurnId,
        ...(promotedFromDispatchAttempt !== undefined ? { promotedFromDispatchAttempt } : {}),
      } : {}),
      ...(promotedAbsorbed ? { promotedAbsorbedTurn: true as const } : {}),
      ...(typeof parsed.capability === 'string' ? { capability: parsed.capability } : {}),
      ...(reconcileHint ? { antigravityReconcileHint: reconcileHint } : {}),
    };
  } catch {
    return { sessionId: '' };
  }
}

/**
 * Was this marker written for THIS live process of THIS session? A successor
 * worker that reattaches a persistent pane adopts the turn its CLI's marker
 * records, so a file merely sitting at that PID's path — the leftover of a
 * since-exited process whose PID the kernel recycled, another session's marker,
 * a legacy marker without the worker's birth stamp — must never be adopted.
 */
export function markerBelongsToLiveProcess(
  raw: string,
  expected: { sessionId: string; procStart: string | undefined },
): boolean {
  const marker = parseIdentityBoundSessionMarker(raw);
  return !!expected.procStart
    && marker.sessionId === expected.sessionId
    && marker.procStart === expected.procStart;
}

/**
 * Strong marker lookup for authority-bearing commands. Unlike the legacy
 * read/reply resolver, this requires the worker's JSON procStart binding and
 * verifies it against the live ancestor process before returning identity.
 */
export function findAuthenticatedAncestorSessionContext(
  dataDir: string,
  startPid: number = process.ppid,
): AuthenticatedAncestorSessionContext | null {
  const markersDir = join(dataDir, '.botmux-cli-pids');
  if (!existsSync(markersDir)) return null;

  let pid = startPid;
  for (let depth = 0; depth < 8 && pid > 1; depth++) {
    const markerPath = join(markersDir, String(pid));
    if (existsSync(markerPath)) {
      let marker: IdentityBoundSessionMarker;
      try {
        marker = parseIdentityBoundSessionMarker(readFileSync(markerPath, 'utf-8'));
      } catch (err) {
        throw new SessionMarkerAuthenticationError(
          `无法读取 CLI process marker ${markerPath}：${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!marker.sessionId || !marker.procStart) {
        throw new SessionMarkerAuthenticationError(
          '后台进程信息不完整，暂时不能执行变更。请运行 botmux restart 后重试。',
        );
      }
      if (!marker.turnId) {
        throw new SessionMarkerAuthenticationError(
          '当前会话还没有绑定到这条消息，暂时不能执行变更。请在原话题重新发送一次；如果仍失败，请运行 botmux restart。',
        );
      }
      const liveStart = readProcessStartIdentity(pid);
      if (!liveStart || liveStart !== marker.procStart) {
        throw new SessionMarkerAuthenticationError(
          `CLI process marker ${markerPath} 已过期或 PID 被复用，拒绝授权`,
        );
      }
      return {
        sessionId: marker.sessionId,
        turnId: marker.turnId,
        ...(marker.identityTurnId ? { identityTurnId: marker.identityTurnId } : {}),
        ...(marker.dispatchAttempt !== undefined ? { dispatchAttempt: marker.dispatchAttempt } : {}),
        ...(marker.linkRefMode ? { linkRefMode: marker.linkRefMode } : {}),
        markerPid: pid,
        ...(marker.capability ? { capability: marker.capability } : {}),
        procStart: marker.procStart,
        ...(marker.queuedTurnId ? { queuedTurnId: marker.queuedTurnId } : {}),
        ...(marker.queuedTurns && marker.queuedTurns.length > 0 ? { queuedTurns: marker.queuedTurns } : {}),
        ...(marker.settledAbsorbedTurns && marker.settledAbsorbedTurns.length > 0
          ? { settledAbsorbedTurns: marker.settledAbsorbedTurns } : {}),
        ...(marker.steerPromotedTurn ? { steerPromotedTurn: true } : {}),
        ...(marker.antigravityReconcileHint ? { antigravityReconcileHint: marker.antigravityReconcileHint } : {}),
      };
    }
    const parent = readParentPid(pid);
    if (!parent) break;
    pid = parent;
  }
  return null;
}

/**
 * Is a process-tree marker safe to treat as THIS process's session origin?
 *
 * Two ways a marker lies, both seen in production:
 *  - Recycled PID: the file was written by a since-exited process, and the kernel
 *    later handed the same PID number to an unrelated process now sitting in our
 *    ancestry. When the marker carries a procStart birth-stamp we can prove this
 *    directly (the live process's start ≠ the recorded one).
 *  - Stale/foreign session: a legacy marker (written before procStart existed) on
 *    a reused PID names a DIFFERENT session than `BOTMUX_SESSION_ID`. That env var
 *    is injected at spawn, never mutates, and is inherited across every reparent,
 *    so it is ground truth for the session this process belongs to; a marker that
 *    disagrees with it is not ours and cannot be verified any other way.
 *
 * This exact pair leaked a PR review across bots: a June legacy marker (no
 * procStart) on a recycled low PID routed a `botmux send` into a different bot's
 * long-closed session. The recycled process was alive, so liveness alone said
 * nothing — only the birth-stamp mismatch OR the env disagreement exposes it.
 */
function isTrustworthyAncestorMarker(
  pid: number,
  marker: IdentityBoundSessionMarker,
  envSessionId: string | undefined,
): boolean {
  if (marker.procStart) {
    const liveStart = readProcessStartIdentity(pid);
    if (!liveStart) {
      logger.warn(`[session-marker] failed to read start identity for pid=${pid}; skipping ancestor marker`);
      return false;
    }
    if (liveStart !== marker.procStart) return false;
  }
  if (envSessionId && marker.sessionId !== envSessionId) return false;
  return true;
}

/**
 * Walk the process tree looking for a CLI-pid marker written by the botmux
 * worker. Legacy markers contain just the session id; new markers are JSON and
 * also carry the current inbound turn id so long-lived CLI processes can route
 * `botmux send` to the correct topic alias on the 2nd/Nth turn.
 *
 * A matched marker is honored only when `isTrustworthyAncestorMarker` clears it
 * against `envSessionId` (the caller threads in the inherited BOTMUX_SESSION_ID;
 * resolveSessionContext and the v3 relay client both pass it explicitly). When
 * omitted, only the procStart birth-stamp check applies — the function never
 * reads the ambient global env itself, so it stays pure and its callers decide
 * what "ground truth" is. An untrustworthy marker — empty, a recycled PID, or a
 * different session than the authoritative env — is skipped and the walk keeps
 * climbing; a genuine ancestor marker may sit higher, and if none does the caller
 * falls back to the env id.
 */
function projectAncestorSessionMarkerContext(
  pid: number,
  marker: IdentityBoundSessionMarker,
): AncestorSessionMarkerContext {
  return {
    sessionId: marker.sessionId,
    ...(marker.turnId ? { turnId: marker.turnId } : {}),
    ...(marker.identityTurnId ? { identityTurnId: marker.identityTurnId } : {}),
    ...(marker.dispatchAttempt !== undefined ? { dispatchAttempt: marker.dispatchAttempt } : {}),
    ...(marker.linkRefMode ? { linkRefMode: marker.linkRefMode } : {}),
    ...(marker.trustedCaller ? { trustedCaller: marker.trustedCaller } : {}),
    ...(marker.trustedController ? { trustedController: marker.trustedController } : {}),
    markerPid: pid,
    ...(marker.queuedTurnId ? { queuedTurnId: marker.queuedTurnId } : {}),
    ...(marker.queuedTurns && marker.queuedTurns.length > 0 ? { queuedTurns: marker.queuedTurns } : {}),
    ...(marker.settledAbsorbedTurns && marker.settledAbsorbedTurns.length > 0
      ? { settledAbsorbedTurns: marker.settledAbsorbedTurns } : {}),
    ...(marker.steerPromotedTurn ? { steerPromotedTurn: true } : {}),
    ...(marker.promotedFromTurnId ? {
      promotedFromTurnId: marker.promotedFromTurnId,
      ...(marker.promotedFromDispatchAttempt !== undefined
        ? { promotedFromDispatchAttempt: marker.promotedFromDispatchAttempt } : {}),
    } : {}),
    ...(marker.promotedAbsorbedTurn ? { promotedAbsorbedTurn: true as const } : {}),
    ...(marker.antigravityReconcileHint ? { antigravityReconcileHint: marker.antigravityReconcileHint } : {}),
  };
}

export function findAncestorSessionMarkerContext(
  dataDir: string,
  startPid: number = process.ppid,
  envSessionId?: string,
): AncestorSessionMarkerContext | null {
  const markersDir = join(dataDir, '.botmux-cli-pids');
  if (!existsSync(markersDir)) return null;

  let pid = startPid;
  for (let depth = 0; depth < 8 && pid > 1; depth++) {
    const markerPath = join(markersDir, String(pid));
    if (existsSync(markerPath)) {
      let marker: IdentityBoundSessionMarker;
      try { marker = parseIdentityBoundSessionMarker(readFileSync(markerPath, 'utf-8')); }
      catch { return { sessionId: '' }; }
      if (marker.sessionId && isTrustworthyAncestorMarker(pid, marker, envSessionId)) {
        return projectAncestorSessionMarkerContext(pid, marker);
      }
      // Marker present but not ours: keep climbing (see doc comment above).
    }
    const parent = readParentPid(pid);
    if (!parent) {
      logger.warn(`[session-marker] failed to read parent pid for pid=${pid}; stopping ancestor marker walk`);
      break;
    }
    pid = parent;
  }
  return null;
}

export function findAncestorSessionContext(
  dataDir: string,
  startPid: number = process.ppid,
  envSessionId?: string,
): AncestorSessionContext | null {
  const markerCtx = findAncestorSessionMarkerContext(dataDir, startPid, envSessionId);
  if (!markerCtx) return null;
  const { markerPid: _, ...ctx } = markerCtx;
  return ctx;
}

export interface AdvanceAncestorSessionTurnOptions {
  /** Expected dispatchAttempt of the consumed host turn (optional; guards cross-attempt mismatch). */
  consumedDispatchAttempt?: number;
  /** Caller-provided gate deciding whether a leading queued turn structurally
   *  proven absorbed into the host turn may be settled with this final instead
   *  of promoted into a new execution turn. Fail-closed when omitted. */
  canSettleAbsorbed?: (
    turn: QueuedTypeAheadTurn,
    marker: AncestorSessionContext,
  ) => boolean;
  /** Runs inside the PID-marker lock before the marker is read. A final sender
   *  uses this to publish its bridge-send marker and advance the queue as one
   *  ordered cross-process transition. Called even when the PID file vanished,
   *  so the delivery marker is not lost with the queue-advance opportunity. */
  beforeTransition?: () => void;
}

export interface AdvanceAncestorSessionTurnResult {
  advanced: boolean;
  turnId?: string;
  /** Omitted when empty so existing `{ advanced, turnId }` expectations stay unchanged. */
  settledAbsorbedTurnIds?: string[];
}

/** Determine which leading contiguous absorbed turns bound to `consumedTurnId`
 *  are structurally eligible to settle with this host turn's final. Scans only
 *  within the contiguous block absorbed into `consumedTurnId` (stopping at the
 *  first non-absorbed or other-host turn), preserving original FIFO order for
 *  any turn not settled. */
export function selectAbsorbedTurnsToSettle(
  marker: AncestorSessionContext,
  consumedTurnId: string | undefined,
  canSettleAbsorbed: ((turn: QueuedTypeAheadTurn, marker: AncestorSessionContext) => boolean) | undefined,
): { settled: SettledAbsorbedTurn[]; remaining: QueuedTypeAheadTurn[] } {
  const queuedTurns = marker.queuedTurns ? [...marker.queuedTurns] : [];
  if (queuedTurns.length === 0 && marker.queuedTurnId) {
    queuedTurns.push({ turnId: marker.queuedTurnId });
  }
  if (!canSettleAbsorbed
    || !consumedTurnId
    || marker.turnId !== consumedTurnId
    || marker.dispatchAttempt !== undefined
    || marker.trustedCaller?.taskContinuation !== undefined) {
    return { settled: [], remaining: queuedTurns };
  }
  const settled: SettledAbsorbedTurn[] = [];
  const remaining: QueuedTypeAheadTurn[] = [];
  let inAbsorbedBlock = true;
  for (const item of queuedTurns) {
    if (!inAbsorbedBlock) {
      remaining.push(item);
      continue;
    }
    const absorbedIntoThisHost = item.inputConsumed === true
      && isValidMarkerIdentityTurnId(item.turnId)
      && item.absorbedIntoTurnId === consumedTurnId
      && item.absorbedIntoDispatchAttempt === marker.dispatchAttempt;
    if (!absorbedIntoThisHost) {
      inAbsorbedBlock = false;
      remaining.push(item);
      continue;
    }
    const structurallyEligible = item.dispatchAttempt === undefined
      && !item.turnId.startsWith('schedule:')
      && !item.turnId.startsWith('wf:')
      && item.trustedCaller?.source !== 'schedule_creator'
      && item.trustedCaller?.taskContinuation === undefined
      && canSettleAbsorbed(item, marker);
    if (structurallyEligible) {
      settled.push({
        turnId: item.turnId,
        hostTurnId: consumedTurnId,
      });
    } else {
      remaining.push(item);
    }
  }
  return { settled, remaining };
}

/**
 * Atomically advances the ancestor process-tree marker to the next queued type-ahead turn.
 * Used when a turn's final response has been successfully delivered so subsequent subcommands
 * inside the same long-lived CLI process will immediately observe the successor turn.
 *
 * When `opts.canSettleAbsorbed` is provided, leading queued turns structurally proven to have
 * been absorbed mid-turn into the just-completed host turn (Claude `attachment(queued_command)`)
 * are settled with that final rather than promoted into a new execution turn.
 */
export function advanceAncestorSessionTurn(
  dataDir: string,
  markerPid: number,
  consumedTurnId?: string,
  opts?: AdvanceAncestorSessionTurnOptions,
): AdvanceAncestorSessionTurnResult {
  const markersDir = join(dataDir, '.botmux-cli-pids');
  const markerPath = join(markersDir, String(markerPid));
  // Without a marker callback the old early return avoids touching the lock.
  // A final-delivery callback must still run when the PID file disappeared.
  if (!existsSync(markerPath) && !opts?.beforeTransition) return { advanced: false };
  return withFileLockSync(markerPath, () => {
    opts?.beforeTransition?.();
    if (!existsSync(markerPath)) return { advanced: false };
    try {
      const raw = readFileSync(markerPath, 'utf-8');
      const marker = parseIdentityBoundSessionMarker(raw);
      if (!marker.sessionId) return { advanced: false };
      if (consumedTurnId && marker.turnId && marker.turnId !== consumedTurnId) {
        return { advanced: false, turnId: marker.turnId };
      }
      if (opts?.consumedDispatchAttempt !== undefined
        && marker.dispatchAttempt !== opts.consumedDispatchAttempt) {
        return { advanced: false, turnId: marker.turnId };
      }
      let rawObj: Record<string, unknown> | undefined;
      if (raw.trim().startsWith('{')) {
        try { rawObj = JSON.parse(raw) as Record<string, unknown>; } catch { /* handled by parseIdentityBoundSessionMarker */ }
      }
      const rootAttemptCorrupted = !!rawObj
        && 'dispatchAttempt' in rawObj
        && rawObj.dispatchAttempt !== undefined
        && rawObj.dispatchAttempt !== null
        && parseDispatchAttempt(rawObj.dispatchAttempt) === undefined;
      // A malformed root tuple cannot authorize either half of the transition:
      // settling would consume follow-ups for an unknown host, while promoting
      // would fabricate a successor from that same corrupt host identity.
      if (rootAttemptCorrupted) return { advanced: false, turnId: marker.turnId };
      const initialQueuedCount = marker.queuedTurns?.length ?? (marker.queuedTurnId ? 1 : 0);
      if (initialQueuedCount === 0) {
        return { advanced: false, turnId: marker.turnId };
      }
      const { settled, remaining: queuedTurns } = selectAbsorbedTurnsToSettle(
        marker,
        consumedTurnId,
        opts?.canSettleAbsorbed,
      );
      const mergedSettled = mergeSettledAbsorbedTurns(marker.settledAbsorbedTurns, settled);
      if (queuedTurns.length === 0) {
        if (settled.length === 0) return { advanced: false, turnId: marker.turnId };
        // Preserve every host-turn field on disk verbatim (capability,
        // identityTurnId, callerOpenId, backgroundHeld, etc.) when staying on
        // the host turn.
        const preservedHost = rawObj ? { ...rawObj } : (JSON.parse(raw) as Record<string, unknown>);
        delete preservedHost.queuedTurnId;
        delete preservedHost.queuedTurns;
        if (mergedSettled && mergedSettled.length > 0) {
          preservedHost.settledAbsorbedTurns = mergedSettled;
        }
        atomicWriteFileSync(markerPath, JSON.stringify(preservedHost), { mode: 0o600, followTargetSymlink: false });
        return {
          advanced: false,
          turnId: marker.turnId,
          settledAbsorbedTurnIds: settled.map(s => s.turnId),
        };
      }
      const nextTurn = queuedTurns.shift()!;
      const nextQueuedTurnId = queuedTurns[0]?.turnId;
      const promotedAbsorbed = nextTurn.inputConsumed === true
        && nextTurn.absorbedIntoTurnId === marker.turnId
        && nextTurn.absorbedIntoDispatchAttempt === marker.dispatchAttempt;
      const preservePreviousHostReplay = promotedAbsorbed || nextTurn.inputConsumed !== true;
      const updatedPayload: Record<string, unknown> = {
        sessionId: marker.sessionId,
        turnId: nextTurn.turnId,
        steerPromotedTurn: true,
        // Ordinary promotion retains the previous host only while the successor
        // has not consumed new input, so a lost sender result can be recovered.
        // Absorbed promotions keep their existing lineage for exact replay, but
        // never use it to suppress the successor's own identical final.
        ...(preservePreviousHostReplay && isValidMarkerIdentityTurnId(marker.turnId) ? {
          promotedFromTurnId: marker.turnId,
          ...(marker.dispatchAttempt !== undefined ? { promotedFromDispatchAttempt: marker.dispatchAttempt } : {}),
        } : {}),
        ...(promotedAbsorbed ? { promotedAbsorbedTurn: true } : {}),
        ...(nextTurn.dispatchAttempt !== undefined ? { dispatchAttempt: nextTurn.dispatchAttempt } : {}),
        ...(nextTurn.linkRefMode ? { linkRefMode: nextTurn.linkRefMode } : {}),
        ...(nextTurn.trustedCaller ? { trustedCaller: nextTurn.trustedCaller } : {}),
        ...(nextTurn.trustedController ? { trustedController: nextTurn.trustedController } : {}),
        ...(nextTurn.antigravityReconcileHint ? { antigravityReconcileHint: nextTurn.antigravityReconcileHint } : {}),
        ...(marker.procStart ? { procStart: marker.procStart } : {}),
        ...(nextQueuedTurnId ? { queuedTurnId: nextQueuedTurnId } : {}),
        ...(queuedTurns.length > 0 ? { queuedTurns } : {}),
        ...(mergedSettled && mergedSettled.length > 0 ? { settledAbsorbedTurns: mergedSettled } : {}),
      };
      atomicWriteFileSync(markerPath, JSON.stringify(updatedPayload), { mode: 0o600, followTargetSymlink: false });
      return {
        advanced: true,
        turnId: nextTurn.turnId,
        ...(settled.length > 0 ? { settledAbsorbedTurnIds: settled.map(s => s.turnId) } : {}),
      };
    } catch {
      return { advanced: false };
    }
  });
}

/**
 * Resolve the owning session for an in-session subcommand (`botmux send`, etc.).
 *
 * Primary signal: the process-tree marker walk above — it carries the fresh
 * per-turn turnId, so it's preferred whenever it resolves a session id.
 *
 * Fallback: `BOTMUX_SESSION_ID` from the environment. The marker walk depends on
 * an unbroken ancestry between this process and the CLI's spawn pid. That link
 * is severed whenever the subcommand runs in a detached/backgrounded process
 * (`run_in_background`, `nohup`, `&`, `setsid` → reparented to init/pid 1),
 * nested deeper than the 8-level walk, or under a separate pid-namespace — in all
 * of which the marker walk returns null even though we ARE inside a botmux
 * session. The worker injects `BOTMUX_SESSION_ID` into the CLI's env, and every
 * descendant inherits it regardless of reparenting, so it stays correct. The
 * session id never changes after spawn, so this fallback can't route to the wrong
 * session; turnId is intentionally omitted (env can't be refreshed per-turn for a
 * long-lived CLI — callers fall back to `BOTMUX_TURN_ID` when they need it).
 */
const ANTIGRAVITY_CONVERSATION_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Extract the owning Antigravity conversation UUID injected into `run_command`
 * shells by the shared `antigravity-cli-daemon`.
 *
 * Subagents inherit both `ANTIGRAVITY_ROOT_CONVERSATION_ID` (the parent
 * session's `cliSessionId`) and `ANTIGRAVITY_CONVERSATION_ID` (the subagent's
 * own id). When `ROOT` is non-empty it is authoritative; a malformed `ROOT`
 * fails closed rather than falling back to the child id.
 */
export function extractAntigravityConversationIdFromEnv(
  env: Record<string, string | undefined>,
): string | undefined {
  if (env.ANTIGRAVITY_ROOT_CONVERSATION_ID !== undefined) {
    const rootRaw = env.ANTIGRAVITY_ROOT_CONVERSATION_ID.trim();
    return ANTIGRAVITY_CONVERSATION_ID_RE.test(rootRaw) ? rootRaw.toLowerCase() : undefined;
  }
  const convRaw = env.ANTIGRAVITY_CONVERSATION_ID?.trim();
  if (convRaw && ANTIGRAVITY_CONVERSATION_ID_RE.test(convRaw)) {
    return convRaw.toLowerCase();
  }
  return undefined;
}

/**
 * Classify whether a PID is a zombie/exited process on Linux or macOS so an
 * unreaped thin-client marker can never supply stale turn metadata even when
 * `readProcessStartIdentity(pid)` still reads the original birth timestamp.
 */
export function isLiveSessionMarkerProcessZombie(
  pid: number,
  deps: {
    platform?: NodeJS.Platform;
    isLinuxZombieFn?: (pid: number) => boolean;
    darwinReadBsdInfoFn?: (pid: number, options?: { includeZombie?: boolean }) => { status: number } | undefined;
  } = {},
): boolean {
  const platform = deps.platform ?? process.platform;
  if (platform === 'linux') {
    return (deps.isLinuxZombieFn ?? isLinuxZombie)(pid);
  }
  if (platform === 'darwin') {
    const info = (deps.darwinReadBsdInfoFn ?? darwinReadLiveProcessBsdInfo)(pid, { includeZombie: true });
    return !info || info.status === DARWIN_SZOMB;
  }
  return false;
}

/**
 * Scan `.botmux-cli-pids/*` for the unique live marker belonging to `sessionId`.
 * Fail-closed: rejects zombies (Linux & macOS), requires a non-empty `procStart`
 * matching live OS process identity, and requires exactly one live marker for
 * `sessionId` so a dead, recycled, or overlapping-generation PID never supplies
 * stale turn metadata. Never exposes top-level `capability`.
 */
function findLiveSessionMarkerContextBySessionId(
  dataDir: string,
  sessionId: string,
): AncestorSessionMarkerContext | null {
  const markersDir = join(dataDir, '.botmux-cli-pids');
  if (!existsSync(markersDir)) return null;
  let entries: string[];
  try {
    entries = readdirSync(markersDir);
  } catch {
    return null;
  }
  const liveMatches: AncestorSessionMarkerContext[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (!Number.isSafeInteger(pid) || pid <= 1) continue;
    let marker: IdentityBoundSessionMarker;
    try {
      marker = parseIdentityBoundSessionMarker(readFileSync(join(markersDir, entry), 'utf-8'));
    } catch {
      continue;
    }
    if (marker.sessionId !== sessionId || !marker.procStart) continue;
    if (isLiveSessionMarkerProcessZombie(pid)) continue;
    const liveStart = readProcessStartIdentity(pid);
    if (!liveStart || liveStart !== marker.procStart) continue;
    liveMatches.push(projectAncestorSessionMarkerContext(pid, marker));
    if (liveMatches.length > 1) return null;
  }
  return liveMatches.length === 1 ? liveMatches[0]! : null;
}

function findLiveSessionMarkerBySessionId(
  dataDir: string,
  sessionId: string,
): AncestorSessionContext | null {
  const marker = findLiveSessionMarkerContextBySessionId(dataDir, sessionId);
  if (!marker) return null;
  const { markerPid: _pid, ...context } = marker;
  return context;
}

const OPENCODE_SESSION_ID_RE = /^ses_[0-9A-Za-z]+$/;

/**
 * Extract the owning OpenCode 2 native session id injected into shell tool
 * subprocesses by the shared `opencode serve --service` daemon.
 */
export function extractOpencodeSessionIdFromEnv(
  env: Record<string, string | undefined>,
): string | undefined {
  const raw = env.OPENCODE_SESSION_ID?.trim();
  return raw && OPENCODE_SESSION_ID_RE.test(raw) ? raw : undefined;
}

export interface SharedServerActiveSessionResolution {
  sessionId?: string;
  conflicted: boolean;
  /** Any store read failed; native evidence is incomplete even if a row matched. */
  lookupFailed: boolean;
  /** True only when OPENCODE_SESSION_ID maps to one active opencode2 row. */
  opencode2Matched: boolean;
  /** The unique opencode2 owner, retained even if another native id conflicts. */
  opencode2SessionId?: string;
  /** Includes ambiguous opencode2 bindings, which must not fall back to env. */
  opencode2Detected: boolean;
}

export type SharedServerSessionLookup = (opts: {
  cliId: string;
  cliSessionId: string;
  dataDir?: string;
  requireSharedServerTransport?: string;
}) => string | readonly string[] | undefined;

/** Resolve all native identities visible to a shared-server tool call. A
 * confirmed opencode2 hit is tracked separately so callers can let its fresh
 * per-invocation identity outrank stale service-start BOTMUX_* env without
 * changing OpenCode v1 or other CLI precedence when no opencode2 row matches. */
export function resolveSharedServerActiveSessionId(
  dataDir: string | undefined,
  env: Record<string, string | undefined>,
  lookup: SharedServerSessionLookup = findActiveSessionIdsByCliSessionId,
): SharedServerActiveSessionResolution {
  const candidates: Array<Omit<Parameters<SharedServerSessionLookup>[0], 'dataDir'>> = [];
  const antigravityConvId = extractAntigravityConversationIdFromEnv(env);
  if (antigravityConvId) {
    candidates.push({
      cliId: 'antigravity',
      cliSessionId: antigravityConvId,
      requireSharedServerTransport: 'agy-connect',
    });
  }
  const opencodeSessionId = extractOpencodeSessionIdFromEnv(env);
  if (opencodeSessionId) {
    candidates.push({
      cliId: 'opencode2',
      cliSessionId: opencodeSessionId,
    });
  }
  let resolved: string | undefined;
  let conflicted = false;
  let lookupFailed = false;
  let opencode2Matched = false;
  let opencode2SessionId: string | undefined;
  let opencode2Detected = false;
  for (const candidate of candidates) {
    let matches: readonly string[];
    try {
      const result = lookup({ ...candidate, dataDir });
      matches = typeof result === 'string' ? [result] : result ?? [];
    } catch {
      conflicted = true;
      lookupFailed = true;
      continue;
    }
    if (candidate.cliId === 'opencode2' && matches.length > 0) opencode2Detected = true;
    if (matches.length === 0) continue;
    if (matches.length !== 1) {
      conflicted = true;
      continue;
    }
    const matched = matches[0]!;
    if (candidate.cliId === 'opencode2') {
      opencode2Matched = true;
      opencode2SessionId = matched;
    }
    // Fail closed if a shared service inherited another CLI's native identity
    // that maps to a different active botmux session.
    if (resolved !== undefined && matched !== resolved) conflicted = true;
    else resolved = matched;
  }
  return { sessionId: resolved, conflicted, lookupFailed, opencode2Matched, opencode2SessionId, opencode2Detected };
}

export interface AmbientSessionCliIdResolution {
  cliId?: string;
  conflicted: boolean;
}

/** Classify an inherited BOTMUX_SESSION_ID without letting a missing native
 * binding hide that the ambient row itself is known opencode2. All copies must
 * agree and every store must be readable; otherwise the identity is unusable. */
export function resolveAmbientSessionCliId(
  dataDir: string | undefined,
  sessionId: string,
): AmbientSessionCliIdResolution {
  try {
    const { matches, unreadableStores } = readSessionRowCopiesAcrossStores(sessionId, dataDir);
    if (unreadableStores > 0 || matches.some(session => typeof session.cliId !== 'string' || !session.cliId)) {
      return { conflicted: true };
    }
    const cliIds = new Set(matches.map(session => session.cliId));
    if (cliIds.size > 1) return { conflicted: true };
    return { cliId: cliIds.size === 1 ? matches[0]!.cliId : undefined, conflicted: false };
  } catch {
    return { conflicted: true };
  }
}

/**
 * Resolve the live thin-client PID marker context across supported shared
 * Server backends (Antigravity `agy-connect` and OpenCode 2 `serve --service`).
 * Fails closed if native ids resolve to different active sessions. A unique
 * active opencode2 hit is fresher than stale service-start `envSessionId`;
 * without one, Antigravity keeps the existing explicit-env consistency guard.
 */
export function findLiveSharedServerSessionMarkerContext(
  dataDir: string,
  envSessionId?: string,
  env: Record<string, string | undefined> = process.env,
  identity: SharedServerActiveSessionResolution = resolveSharedServerActiveSessionId(dataDir, env),
): AncestorSessionMarkerContext | null {
  const { sessionId: matchedSessionId, conflicted, opencode2Matched, opencode2Detected } = identity;
  if (conflicted || !matchedSessionId || (opencode2Detected && !opencode2Matched)) return null;
  if (!opencode2Matched && envSessionId && matchedSessionId !== envSessionId) return null;
  return findLiveSessionMarkerContextBySessionId(dataDir, matchedSessionId);
}

/**
 * Linux host CLI preflight. Reuse the native binding and live marker lookup
 * above, but require an actual service ancestry before borrowing another
 * tree's marker. A normal pane can still prove its own turn independently.
 */
export function verifyOpenCode2ToolOrigin(dataDir: string): AncestorSessionMarkerContext | undefined {
  if (process.platform !== 'linux') return;
  const lineage = [process.pid];
  for (let pid = process.ppid; pid > 1 && lineage.length < 40; pid = readParentPid(pid) ?? 0) {
    lineage.unshift(pid);
    if (isOpenCodeService(pid)) break;
  }
  const shared = isOpenCodeService(lineage[0]);
  const nativeId = extractOpencodeSessionIdFromEnv(process.env);
  if (!shared && !nativeId) return;
  const identity = resolveSharedServerActiveSessionId(dataDir, process.env);
  if (!shared) {
    if (!identity.opencode2Detected) return; // v1 or unrelated CLI
    const ancestor = findAuthenticatedAncestorSessionContext(dataDir);
    if (ancestor && ancestor.sessionId === identity.opencode2SessionId) return;
    throw new SessionMarkerAuthenticationError('unverified OpenCode 2 service ancestry');
  }
  const marker = findLiveSharedServerSessionMarkerContext(dataDir, undefined, process.env, identity);
  if (!nativeId || !identity.opencode2Matched || !marker?.turnId
    || !matchesOpenCodeService(lineage, dataDir, nativeId, marker)) {
    throw new SessionMarkerAuthenticationError('no verified OpenCode 2 service and live turn');
  }
  return marker;
}

export function resolveSessionContext(
  dataDir: string,
  envSessionId: string | undefined,
  startPid: number = process.ppid,
  originChannelId: string | undefined = process.env.BOTMUX_ORIGIN_CHANNEL_ID,
  env: Record<string, string | undefined> = process.env,
): AncestorSessionContext | null {
  // Pass envSessionId as ground truth so the walk rejects a recycled-PID marker
  // that names a different (stale/foreign) session than the one we belong to.
  const fromMarker = findAncestorSessionContext(dataDir, startPid, envSessionId);
  // A live process-tree marker is the primary source whenever it is visible.
  // Per-session capability snapshots may survive SIGKILL or a later config
  // change that disables read isolation; they are only a fallback for the
  // macOS profile where the shared marker directory is intentionally hidden.
  if (fromMarker && fromMarker.sessionId) return fromMarker;
  // OpenCode injects OPENCODE_SESSION_ID for each tool invocation, whereas a
  // shared service's BOTMUX_* env belongs to whichever client started it. Once
  // the native id maps to a unique active opencode2 row, that fresh identity is
  // authoritative over stale ambient env (including a protected ambient claim).
  // With no opencode2 hit, retain the old env/capability path for v1/other CLIs.
  const sharedServerIdentity = extractOpencodeSessionIdFromEnv(env)
    ? resolveSharedServerActiveSessionId(dataDir, env)
    : undefined;
  const ambientIdentity = sharedServerIdentity && !sharedServerIdentity.opencode2Matched && envSessionId
    ? resolveAmbientSessionCliId(dataDir, envSessionId)
    : undefined;
  if (sharedServerIdentity && (sharedServerIdentity.opencode2Detected
    || sharedServerIdentity.conflicted
    || ambientIdentity?.conflicted
    || ambientIdentity?.cliId === 'opencode2')) {
    const { conflicted, opencode2Matched, opencode2SessionId } = sharedServerIdentity;
    if (conflicted || ambientIdentity?.conflicted || !opencode2Matched || !opencode2SessionId) return null;
    return findLiveSessionMarkerBySessionId(dataDir, opencode2SessionId) ?? { sessionId: opencode2SessionId };
  }
  // Read-isolated macOS sessions cannot read the shared PID-marker directory.
  // Their exact per-session capability carve-out carries one atomically rotated
  // turn snapshot, preserving fresh routing without treating the tuple itself
  // as daemon authority. It is consulted only when no live marker is visible,
  // so fields from two generations are never mixed.
  const protectedClaim = envSessionId
    ? readManagedOriginCapability(dataDir, envSessionId, undefined, originChannelId)
    : null;
  if (protectedClaim) {
    return {
      sessionId: protectedClaim.sessionId,
      ...(protectedClaim.turnId ? { turnId: protectedClaim.turnId } : {}),
      ...(protectedClaim.dispatchAttempt !== undefined
        ? { dispatchAttempt: protectedClaim.dispatchAttempt }
        : {}),
      ...(protectedClaim.linkRefMode ? { linkRefMode: protectedClaim.linkRefMode } : {}),
    };
  }
  // Shared Server backends (Antigravity `agy-connect` and OpenCode 2 `serve
  // --service`) execute tool shells outside BotMux's tmux pane ancestry, so no
  // ancestor PID marker is visible and `BOTMUX_TURN_ID` is absent or stale.
  // Fail-closed fallback: map the server-injected native session id to the
  // sole active Botmux session, then adopt the live thin-client PID marker's
  // turn context when birth-stamp verification succeeds. Without a confirmed
  // opencode2 hit, an explicitly supplied envSessionId remains authoritative
  // and a native Antigravity match may only fill in that same session's marker.
  const { sessionId: matchedSessionId, conflicted } = sharedServerIdentity
    ?? resolveSharedServerActiveSessionId(dataDir, env);
  if (conflicted) {
    return envSessionId ? { sessionId: envSessionId } : null;
  }
  if (matchedSessionId && (!envSessionId || matchedSessionId === envSessionId)) {
    return findLiveSessionMarkerBySessionId(dataDir, matchedSessionId) ?? { sessionId: matchedSessionId };
  }
  if (envSessionId) return { sessionId: envSessionId };
  return fromMarker;
}
