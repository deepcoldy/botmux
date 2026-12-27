import { isOpenCodeService, matchesOpenCodeService } from './opencode2-service-origin.js';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
} from 'node:fs';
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

const MAX_MARKER_FILE_BYTES = 256 * 1024;
const LEGACY_SESSION_ID_MAX_LEN = 256;
const MAX_SANITIZE_DEPTH = 6;
const DANGEROUS_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DISALLOWED_LEGACY_SESSION_IDS = new Set(['null', 'true', 'false', 'undefined', 'NaN']);

type MarkersDirState =
  | { status: 'valid'; path: string }
  | { status: 'missing'; path: string }
  | { status: 'unsafe'; path: string; reason: string };

type SafeMarkerReadResult =
  | { status: 'ok'; content: string }
  | { status: 'missing' }
  | { status: 'unsafe'; reason: string }
  | { status: 'error'; message: string };

function isValidMarkerPid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 1;
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function ownProp(obj: object, key: string): unknown {
  return hasOwn(obj, key) ? (obj as Record<string, unknown>)[key] : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizeJsonValue(value: unknown, depth: number): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_SANITIZE_DEPTH) return undefined;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const sanitized = sanitizeJsonValue(item, depth + 1);
      if (sanitized !== undefined) out.push(sanitized);
    }
    return out;
  }
  if (!isPlainRecord(value)) return undefined;
  return sanitizePlainObjectInternal(value, depth + 1);
}

function sanitizePlainObjectInternal(
  obj: Record<string, unknown>,
  depth: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj)) {
    if (DANGEROUS_OBJECT_KEYS.has(key)) continue;
    if (!hasOwn(obj, key)) continue;
    const val = sanitizeJsonValue(obj[key], depth);
    if (val !== undefined) {
      Object.defineProperty(out, key, {
        value: val,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

function sanitizePlainObject(
  value: unknown,
  maxDepth: number = MAX_SANITIZE_DEPTH,
): Record<string, unknown> | undefined {
  if (!isPlainRecord(value)) return undefined;
  const startDepth = Math.max(0, MAX_SANITIZE_DEPTH - maxDepth);
  return sanitizePlainObjectInternal(value, startDepth);
}

function isValidLegacySessionId(text: string): boolean {
  if (!text || text.length > LEGACY_SESSION_ID_MAX_LEN) return false;
  if (/[\x00-\x20\x7f]/.test(text)) return false;
  const first = text[0];
  if (first === '[' || first === ']' || first === '}' || first === '"' || first === "'") return false;
  if (DISALLOWED_LEGACY_SESSION_IDS.has(text)) return false;
  return true;
}

function inspectMarkersDir(dataDir: string): MarkersDirState {
  const markersDir = join(dataDir, '.botmux-cli-pids');
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(markersDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { status: 'missing', path: markersDir };
    return { status: 'unsafe', path: markersDir, reason: code || 'lstat_failed' };
  }
  if (st.isSymbolicLink()) {
    return { status: 'unsafe', path: markersDir, reason: 'symlink' };
  }
  if (!st.isDirectory()) {
    return { status: 'unsafe', path: markersDir, reason: 'not_directory' };
  }
  return { status: 'valid', path: markersDir };
}

function readMarkerFileSafely(
  markerPath: string,
  maxBytes: number = MAX_MARKER_FILE_BYTES,
): SafeMarkerReadResult {
  if (process.platform === 'win32') {
    try {
      const lst = lstatSync(markerPath);
      if (lst.isSymbolicLink()) return { status: 'unsafe', reason: 'symlink' };
      if (!lst.isFile()) return { status: 'unsafe', reason: 'not_regular_file' };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') return { status: 'missing' };
      return { status: 'error', message: err instanceof Error ? err.message : String(err) };
    }
  }
  const openFlags = fsConstants.O_RDONLY
    | (process.platform === 'win32'
      ? 0
      : (fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0)));
  let fd: number;
  try {
    fd = openSync(markerPath, openFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { status: 'missing' };
    if (code === 'ELOOP' || code === 'EMLINK') return { status: 'unsafe', reason: 'symlink' };
    if (code === 'EISDIR' || code === 'ENOTDIR') return { status: 'unsafe', reason: 'not_regular_file' };
    return { status: 'error', message: err instanceof Error ? err.message : String(err) };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { status: 'unsafe', reason: 'not_regular_file' };
    if (st.size > maxBytes) return { status: 'unsafe', reason: 'file_too_large' };
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let bufSize = Math.min(maxBytes + 1, Math.max(st.size + 1, 4096));
    while (true) {
      const remainingAllowance = (maxBytes + 1) - totalBytes;
      const toRead = Math.min(bufSize, remainingAllowance);
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = readSync(fd, buf, 0, toRead, null);
      if (bytesRead <= 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        return { status: 'unsafe', reason: 'file_too_large' };
      }
      chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
      bufSize = Math.min(64 * 1024, (maxBytes + 1) - totalBytes);
    }
    const content = chunks.length === 0
      ? ''
      : (chunks.length === 1 ? chunks[0]!.toString('utf-8') : Buffer.concat(chunks, totalBytes).toString('utf-8'));
    return { status: 'ok', content };
  } catch (err) {
    return { status: 'error', message: err instanceof Error ? err.message : String(err) };
  } finally {
    try { closeSync(fd); } catch { /* best effort */ }
  }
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
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  if (ownProp(raw, 'inputConsumed') !== true) return undefined;
  if (!isValidMarkerIdentityTurnId(turnId)) return undefined;
  const absorbedIntoTurnId = ownProp(raw, 'absorbedIntoTurnId');
  if (!isValidMarkerIdentityTurnId(absorbedIntoTurnId)) return undefined;
  if (absorbedIntoTurnId === turnId) return undefined;
  const rawDispatchAttempt = ownProp(raw, 'dispatchAttempt');
  if (hasOwn(raw, 'dispatchAttempt') && rawDispatchAttempt !== undefined && rawDispatchAttempt !== null
    && parseDispatchAttempt(rawDispatchAttempt) === undefined) {
    return undefined;
  }
  const rawHostAttempt = ownProp(raw, 'absorbedIntoDispatchAttempt');
  const hasAttemptField = hasOwn(raw, 'absorbedIntoDispatchAttempt') && rawHostAttempt !== undefined;
  const hostAttempt = hasAttemptField ? parseDispatchAttempt(rawHostAttempt) : undefined;
  if (hasAttemptField && hostAttempt === undefined) return undefined;
  return {
    absorbedIntoTurnId,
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
    const turnId = ownProp(rec, 'turnId');
    const hostTurnId = ownProp(rec, 'hostTurnId');
    if (!isValidMarkerIdentityTurnId(turnId) || !isValidMarkerIdentityTurnId(hostTurnId)) continue;
    if (turnId === hostTurnId) continue;
    const rawAttempt = ownProp(rec, 'dispatchAttempt');
    const hasAttempt = hasOwn(rec, 'dispatchAttempt') && rawAttempt !== undefined;
    const attempt = hasAttempt ? parseDispatchAttempt(rawAttempt) : undefined;
    if (hasAttempt && attempt === undefined) continue;
    const rawHostAttempt = ownProp(rec, 'hostDispatchAttempt');
    const hasHostAttempt = hasOwn(rec, 'hostDispatchAttempt') && rawHostAttempt !== undefined;
    const hostAttempt = hasHostAttempt ? parseDispatchAttempt(rawHostAttempt) : undefined;
    if (hasHostAttempt && hostAttempt === undefined) continue;
    const key = `${turnId}\0${attempt ?? ''}`;
    deduped.delete(key);
    deduped.set(key, {
      turnId,
      ...(attempt !== undefined ? { dispatchAttempt: attempt } : {}),
      hostTurnId,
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
  const rawTextSha256 = ownProp(hint, 'textSha256');
  if (typeof rawTextSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(rawTextSha256)) return undefined;
  const rawTranscriptPath = ownProp(hint, 'sampledTranscriptPath');
  const sampledTranscriptPath = typeof rawTranscriptPath === 'string'
    && rawTranscriptPath.length > 0 && rawTranscriptPath.length <= 4096
    ? rawTranscriptPath : undefined;
  const rawMinByteOffset = ownProp(hint, 'minByteOffset');
  const minByteOffset = typeof rawMinByteOffset === 'number'
    && Number.isSafeInteger(rawMinByteOffset) && rawMinByteOffset >= 0
    ? rawMinByteOffset : undefined;
  const rawSkipPriorMatches = ownProp(hint, 'skipPriorMatches');
  const skipPriorMatches = typeof rawSkipPriorMatches === 'number'
    && Number.isSafeInteger(rawSkipPriorMatches) && rawSkipPriorMatches >= 0
    ? rawSkipPriorMatches : undefined;
  // Optional fields are atomic with the hash: dropping an invalid offset but
  // retaining the hash would re-open matching from byte zero and could assign
  // an older identical USER_INPUT to a different scheduled turn.
  if (hasOwn(hint, 'sampledTranscriptPath') && sampledTranscriptPath === undefined) return undefined;
  if (hasOwn(hint, 'minByteOffset') && minByteOffset === undefined) return undefined;
  if (hasOwn(hint, 'skipPriorMatches') && skipPriorMatches === undefined) return undefined;
  return {
    textSha256: rawTextSha256,
    ...(sampledTranscriptPath ? { sampledTranscriptPath } : {}),
    ...(minByteOffset !== undefined ? { minByteOffset } : {}),
    ...(skipPriorMatches !== undefined && skipPriorMatches > 0 ? { skipPriorMatches } : {}),
  };
}

function parseIdentityBoundSessionMarker(raw: string): IdentityBoundSessionMarker {
  const text = raw.trim();
  if (!text.startsWith('{')) {
    return isValidLegacySessionId(text) ? { sessionId: text } : { sessionId: '' };
  }
  try {
    const parsedRaw = JSON.parse(text) as unknown;
    if (!isPlainRecord(parsedRaw)) return { sessionId: '' };
    const parsed = parsedRaw;
    const rawSessionId = ownProp(parsed, 'sessionId');
    const rawTurnId = ownProp(parsed, 'turnId');
    const turnId = isValidMarkerIdentityTurnId(rawTurnId) ? rawTurnId : undefined;
    const rawIdentityTurnId = ownProp(parsed, 'identityTurnId');
    const dispatchAttempt = parseDispatchAttempt(ownProp(parsed, 'dispatchAttempt'));
    const rawLinkRefMode = ownProp(parsed, 'linkRefMode');
    const linkRefMode = rawLinkRefMode === 'observe' || rawLinkRefMode === 'enabled'
      ? rawLinkRefMode
      : undefined;
    const rawQueuedTurns = ownProp(parsed, 'queuedTurns');
    const queuedTurns = Array.isArray(rawQueuedTurns)
      ? rawQueuedTurns
          .filter((t): t is Record<string, unknown> => isPlainRecord(t) && isValidMarkerIdentityTurnId(ownProp(t, 'turnId')))
          .map((t) => {
            const itemTurnId = ownProp(t, 'turnId') as string;
            const attempt = parseDispatchAttempt(ownProp(t, 'dispatchAttempt'));
            const reconcileHint = parseAntigravityReconcileHint(ownProp(t, 'antigravityReconcileHint'));
            const absorbed = parseAbsorbedHostBinding(t, itemTurnId);
            const rawItemLinkRefMode = ownProp(t, 'linkRefMode');
            const itemLinkRefMode: Exclude<LinkRefMode, 'disabled'> | undefined =
              rawItemLinkRefMode === 'observe' || rawItemLinkRefMode === 'enabled'
                ? rawItemLinkRefMode
                : undefined;
            const itemTrustedCaller = sanitizePlainObject(ownProp(t, 'trustedCaller'));
            const itemTrustedController = sanitizePlainObject(ownProp(t, 'trustedController'));
            return {
              turnId: itemTurnId,
              ...(ownProp(t, 'inputConsumed') === true ? { inputConsumed: true as const } : {}),
              ...(absorbed ?? {}),
              ...(attempt !== undefined ? { dispatchAttempt: attempt } : {}),
              ...(itemLinkRefMode ? { linkRefMode: itemLinkRefMode } : {}),
              ...(itemTrustedCaller ? { trustedCaller: itemTrustedCaller as unknown as TrustedCaller } : {}),
              ...(itemTrustedController ? { trustedController: itemTrustedController as unknown as TrustedCaller } : {}),
              ...(reconcileHint ? { antigravityReconcileHint: reconcileHint } : {}),
            };
          })
      : undefined;
    const settledAbsorbedTurns = parseSettledAbsorbedTurns(ownProp(parsed, 'settledAbsorbedTurns'));
    const rawQueuedTurnId = ownProp(parsed, 'queuedTurnId');
    const queuedTurnId = isValidMarkerIdentityTurnId(rawQueuedTurnId)
      ? rawQueuedTurnId
      : (queuedTurns && queuedTurns.length > 0 ? queuedTurns[0].turnId : undefined);
    const reconcileHint = parseAntigravityReconcileHint(ownProp(parsed, 'antigravityReconcileHint'));
    const rawPromotedFromTurnId = ownProp(parsed, 'promotedFromTurnId');
    const promotedFromTurnId = isValidMarkerIdentityTurnId(rawPromotedFromTurnId)
      ? rawPromotedFromTurnId
      : undefined;
    const promotedFromDispatchAttempt = parseDispatchAttempt(ownProp(parsed, 'promotedFromDispatchAttempt'));
    const promotedAbsorbed = ownProp(parsed, 'promotedAbsorbedTurn') === true
      && !!promotedFromTurnId
      && promotedFromTurnId !== turnId;
    const trustedCaller = sanitizePlainObject(ownProp(parsed, 'trustedCaller'));
    const trustedController = sanitizePlainObject(ownProp(parsed, 'trustedController'));
    const rawProcStart = ownProp(parsed, 'procStart');
    const rawCapability = ownProp(parsed, 'capability');
    return {
      sessionId: typeof rawSessionId === 'string' ? rawSessionId : '',
      ...(turnId ? { turnId } : {}),
      ...(isValidMarkerIdentityTurnId(rawIdentityTurnId)
        ? { identityTurnId: rawIdentityTurnId }
        : {}),
      ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
      ...(linkRefMode ? { linkRefMode } : {}),
      ...(trustedCaller ? { trustedCaller: trustedCaller as unknown as TrustedCaller } : {}),
      ...(trustedController ? { trustedController: trustedController as unknown as TrustedCaller } : {}),
      ...(typeof rawProcStart === 'string' ? { procStart: rawProcStart } : {}),
      ...(queuedTurnId ? { queuedTurnId } : {}),
      ...(queuedTurns && queuedTurns.length > 0 ? { queuedTurns } : {}),
      ...(settledAbsorbedTurns && settledAbsorbedTurns.length > 0 ? { settledAbsorbedTurns } : {}),
      ...(ownProp(parsed, 'steerPromotedTurn') === true ? { steerPromotedTurn: true } : {}),
      ...(promotedFromTurnId && promotedFromTurnId !== turnId ? {
        promotedFromTurnId,
        ...(promotedFromDispatchAttempt !== undefined ? { promotedFromDispatchAttempt } : {}),
      } : {}),
      ...(promotedAbsorbed ? { promotedAbsorbedTurn: true as const } : {}),
      ...(typeof rawCapability === 'string' ? { capability: rawCapability } : {}),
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
  const dirState = inspectMarkersDir(dataDir);
  if (dirState.status === 'missing') return null;
  if (dirState.status === 'unsafe') {
    throw new SessionMarkerAuthenticationError(
      `CLI process marker 目录不安全（${dirState.reason}），拒绝授权`,
    );
  }
  if (!isValidMarkerPid(startPid)) return null;

  let pid = startPid;
  for (let depth = 0; depth < 8 && isValidMarkerPid(pid); depth++) {
    const markerPath = join(dirState.path, String(pid));
    const readResult = readMarkerFileSafely(markerPath);
    if (readResult.status === 'unsafe') {
      throw new SessionMarkerAuthenticationError(
        `CLI process marker ${markerPath} 不安全（${readResult.reason}），拒绝授权`,
      );
    }
    if (readResult.status === 'error') {
      throw new SessionMarkerAuthenticationError(
        `无法读取 CLI process marker ${markerPath}：${readResult.message}`,
      );
    }
    if (readResult.status === 'ok') {
      const marker = parseIdentityBoundSessionMarker(readResult.content);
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
  const dirState = inspectMarkersDir(dataDir);
  if (dirState.status === 'missing') return null;
  if (dirState.status === 'unsafe') {
    logger.warn(`[session-marker] refusing unsafe markers dir (${dirState.reason})`);
    return null;
  }
  if (!isValidMarkerPid(startPid)) return null;

  let pid = startPid;
  for (let depth = 0; depth < 8 && isValidMarkerPid(pid); depth++) {
    const markerPath = join(dirState.path, String(pid));
    const readResult = readMarkerFileSafely(markerPath);
    if (readResult.status === 'ok') {
      const marker = parseIdentityBoundSessionMarker(readResult.content);
      if (marker.sessionId && isTrustworthyAncestorMarker(pid, marker, envSessionId)) {
        return projectAncestorSessionMarkerContext(pid, marker);
      }
      // Marker present but not ours: keep climbing (see doc comment above).
    } else if (readResult.status === 'unsafe' || readResult.status === 'error') {
      logger.warn(
        `[session-marker] skipping unreadable or unsafe ancestor marker pid=${pid} (${readResult.status === 'unsafe' ? readResult.reason : readResult.message})`,
      );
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
  if (!isValidMarkerPid(markerPid)) {
    logger.warn(`[session-marker] refusing to advance turn for invalid markerPid=${String(markerPid)}`);
    opts?.beforeTransition?.();
    return { advanced: false };
  }
  const dirState = inspectMarkersDir(dataDir);
  if (dirState.status === 'missing') {
    opts?.beforeTransition?.();
    return { advanced: false };
  }
  if (dirState.status === 'unsafe') {
    logger.warn(`[session-marker] refusing to advance turn in unsafe markers dir (${dirState.reason})`);
    opts?.beforeTransition?.();
    return { advanced: false };
  }
  const markerPath = join(dirState.path, String(markerPid));
  // Without a marker callback the old early return avoids touching the lock.
  // A final-delivery callback must still run when the PID file disappeared.
  if (!opts?.beforeTransition) {
    try {
      const st = lstatSync(markerPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        logger.warn(`[session-marker] refusing to advance unsafe marker pid=${markerPid}`);
        return { advanced: false };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { advanced: false };
      logger.warn(`[session-marker] failed to inspect marker pid=${markerPid}: ${err instanceof Error ? err.message : String(err)}`);
      return { advanced: false };
    }
  }
  let beforeTransitionRan = false;
  try {
    return withFileLockSync(markerPath, () => {
      beforeTransitionRan = true;
      opts?.beforeTransition?.();
      try {
        const lockedDirState = inspectMarkersDir(dataDir);
        if (lockedDirState.status !== 'valid') {
          if (lockedDirState.status === 'unsafe') {
            logger.warn(`[session-marker] refusing to advance turn in unsafe markers dir (${lockedDirState.reason})`);
          }
          return { advanced: false };
        }
        const readResult = readMarkerFileSafely(markerPath);
        if (readResult.status === 'missing') return { advanced: false };
        if (readResult.status !== 'ok') {
          logger.warn(
            `[session-marker] refusing to advance unreadable or unsafe marker pid=${markerPid} (${readResult.status === 'unsafe' ? readResult.reason : readResult.message})`,
          );
          return { advanced: false };
        }
        const raw = readResult.content;
        const marker = parseIdentityBoundSessionMarker(raw);
        if (!marker.sessionId) return { advanced: false };
        if (consumedTurnId && marker.turnId !== consumedTurnId) {
          return { advanced: false, ...(marker.turnId ? { turnId: marker.turnId } : {}) };
        }
        if (opts?.consumedDispatchAttempt !== undefined
          && marker.dispatchAttempt !== opts.consumedDispatchAttempt) {
          return { advanced: false, ...(marker.turnId ? { turnId: marker.turnId } : {}) };
        }
        let rawObj: Record<string, unknown> | undefined;
        if (raw.trim().startsWith('{')) {
          try {
            const parsed = JSON.parse(raw) as unknown;
            if (isPlainRecord(parsed)) rawObj = parsed;
          } catch { /* handled by parseIdentityBoundSessionMarker */ }
        }
        const rawRootAttempt = rawObj ? ownProp(rawObj, 'dispatchAttempt') : undefined;
        const rootAttemptCorrupted = !!rawObj
          && hasOwn(rawObj, 'dispatchAttempt')
          && rawRootAttempt !== undefined
          && rawRootAttempt !== null
          && parseDispatchAttempt(rawRootAttempt) === undefined;
        // A malformed root tuple cannot authorize either half of the transition:
        // settling would consume follow-ups for an unknown host, while promoting
        // would fabricate a successor from that same corrupt host identity.
        if (rootAttemptCorrupted) {
          return { advanced: false, ...(marker.turnId ? { turnId: marker.turnId } : {}) };
        }
        const initialQueuedCount = marker.queuedTurns?.length ?? (marker.queuedTurnId ? 1 : 0);
        if (initialQueuedCount === 0) {
          return { advanced: false, ...(marker.turnId ? { turnId: marker.turnId } : {}) };
        }
        const { settled, remaining: queuedTurns } = selectAbsorbedTurnsToSettle(
          marker,
          consumedTurnId,
          opts?.canSettleAbsorbed,
        );
        const mergedSettled = mergeSettledAbsorbedTurns(marker.settledAbsorbedTurns, settled);
        const assertMarkersDirStillSafe = (): void => {
          const currentDirState = inspectMarkersDir(dataDir);
          if (currentDirState.status !== 'valid') {
            throw new Error(
              `unsafe markers dir before rename (${currentDirState.status === 'unsafe' ? currentDirState.reason : 'missing'})`,
            );
          }
          try {
            const targetStat = lstatSync(markerPath);
            if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
              throw new Error('unsafe marker target before rename');
            }
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
          }
        };
        if (queuedTurns.length === 0) {
          if (settled.length === 0) {
            return { advanced: false, ...(marker.turnId ? { turnId: marker.turnId } : {}) };
          }
          // Preserve every safe host-turn field on disk verbatim (capability,
          // identityTurnId, callerOpenId, backgroundHeld, etc.) when staying on
          // the host turn, while stripping prototype-pollution keys.
          const preservedHost = rawObj ? sanitizePlainObject(rawObj) : undefined;
          if (!preservedHost) {
            logger.warn(`[session-marker] refusing to persist non-object host marker for pid=${markerPid}`);
            return { advanced: false, ...(marker.turnId ? { turnId: marker.turnId } : {}) };
          }
          delete preservedHost.queuedTurnId;
          delete preservedHost.queuedTurns;
          if (hasOwn(preservedHost, 'trustedCaller') && !isPlainRecord(preservedHost.trustedCaller)) {
            delete preservedHost.trustedCaller;
          }
          if (hasOwn(preservedHost, 'trustedController') && !isPlainRecord(preservedHost.trustedController)) {
            delete preservedHost.trustedController;
          }
          if (mergedSettled && mergedSettled.length > 0) {
            preservedHost.settledAbsorbedTurns = mergedSettled;
          }
          atomicWriteFileSync(markerPath, JSON.stringify(preservedHost), {
            mode: 0o600,
            followTargetSymlink: false,
            preRename: assertMarkersDirStillSafe,
          });
          return {
            advanced: false,
            ...(marker.turnId ? { turnId: marker.turnId } : {}),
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
        atomicWriteFileSync(markerPath, JSON.stringify(updatedPayload), {
          mode: 0o600,
          followTargetSymlink: false,
          preRename: assertMarkersDirStillSafe,
        });
        return {
          advanced: true,
          turnId: nextTurn.turnId,
          ...(settled.length > 0 ? { settledAbsorbedTurnIds: settled.map(s => s.turnId) } : {}),
        };
      } catch (err) {
        logger.warn(`[session-marker] failed to advance turn for pid=${markerPid}: ${err instanceof Error ? err.message : String(err)}`);
        return { advanced: false };
      }
    });
  } catch (err) {
    if (beforeTransitionRan) throw err;
    logger.warn(`[session-marker] failed to acquire marker lock for pid=${markerPid}: ${err instanceof Error ? err.message : String(err)}`);
    opts?.beforeTransition?.();
    return { advanced: false };
  }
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
  const dirState = inspectMarkersDir(dataDir);
  if (dirState.status === 'missing') return null;
  if (dirState.status === 'unsafe') {
    logger.warn(`[session-marker] refusing unsafe markers dir (${dirState.reason})`);
    return null;
  }
  let entries: string[];
  try {
    entries = readdirSync(dirState.path);
  } catch {
    return null;
  }
  const liveMatches: AncestorSessionMarkerContext[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (!isValidMarkerPid(pid)) continue;
    const readResult = readMarkerFileSafely(join(dirState.path, entry));
    if (readResult.status === 'missing') continue;
    if (readResult.status !== 'ok') {
      logger.warn(
        `[session-marker] skipping unreadable or unsafe live marker pid=${pid} (${readResult.status === 'unsafe' ? readResult.reason : readResult.message})`,
      );
      continue;
    }
    const marker = parseIdentityBoundSessionMarker(readResult.content);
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
