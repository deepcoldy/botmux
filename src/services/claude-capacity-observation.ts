import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, statSync, type Stats } from 'node:fs';
import { isAbsolute } from 'node:path';
import { resolveClaudeJsonlPath } from '../adapters/cli/claude-code.js';
import type { Session } from '../types.js';
import type { ExecutionCapacityRecord } from './execution-capacity.js';
import { extractTurnStartText, isMeaningfulUserEvent, isMeaningfulQueuedCommand, isMidTurnAbsorbedQueuedCommand, normaliseForFingerprint,
  normaliseTranscriptFingerprintCandidateSet, isClaudeMainTurnStart, isClaudeTurnDurationEvent,
  isClaudeTurnTerminalEvent, isMainThreadApiRequestEvent, isClaudeStopHookContinuationEvent, parseTaskNotification, type TranscriptEvent } from './claude-transcript.js';

export interface CapacityObservationInput {
  turnId: string;
  dispatchAttempt?: number;
  content: string;
  submittedAtMs: number;
  nativeUserProof?: { uuid: string; timestampMs: number; transcriptOffset: number };
}
export interface ClaudeCapacityObservationProof {
  path: string;
  fileIdentity: string;
  frontier: number;
  prefixHash: string;
}
export interface ClaudeCapacityObservation {
  inputs: CapacityObservationInput[];
  proof: ClaudeCapacityObservationProof;
}
export function observationInputDigest(content: string): string {
  return createHash('sha256').update(normaliseForFingerprint(content)).digest('hex');
}

/** Return the exact daemon-frozen bytes, not a second path-based read that
 * could observe a replacement file between proof validation and attribution. */
export function readClaudeCapacityObservationPrefix(proof: ClaudeCapacityObservationProof): Buffer | undefined {
  if (!isAbsolute(proof.path) || !Number.isSafeInteger(proof.frontier) || proof.frontier <= 0
    || proof.frontier > 64 * 1024 * 1024 || !/^[a-f0-9]{64}$/.test(proof.prefixHash)) return;
  let fd: number | undefined;
  try {
    fd = openSync(proof.path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const matches = (stat: Stats) => stat.isFile() && stat.size >= proof.frontier
      && JSON.stringify([stat.dev, stat.ino]) === proof.fileIdentity;
    if (!matches(fstatSync(fd))) return;
    const bytes = Buffer.alloc(proof.frontier);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) return;
      offset += count;
    }
    if (bytes[bytes.length - 1] !== 10
      || createHash('sha256').update(bytes).digest('hex') !== proof.prefixHash
      || !matches(fstatSync(fd)) || !matches(statSync(proof.path))) return;
    return bytes;
  } catch { return; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Replay only proven owner windows. Completed intervening human turns stay
 * historical; they may not donate a terminal to an unclosed owner. Background
 * task state is seeded separately from full history and is never cleared here. */
export function selectClaudeCapacityObservationReplay(events: readonly TranscriptEvent[],
  ownedUuids: ReadonlySet<string>, nativeSessionId: string): TranscriptEvent[] | undefined {
  const replay: TranscriptEvent[] = [];
  let window: 'owned' | 'historical' | undefined;
  let historicalEnd = false;
  let ownedEnd = false;
  for (const event of events) {
    if (event.isSidechain === true) continue;
    if (event.sessionId !== undefined && event.sessionId !== nativeSessionId) return;
    const start = isMeaningfulUserEvent(event) || isMeaningfulQueuedCommand(event) || isMidTurnAbsorbedQueuedCommand(event);
    // Dequeue is bookkeeping, sometimes before the previous duration marker.
    // Scheduled/task wakes have different boundaries and remain quarantined.
    if (!start && event.type !== 'queue-operation' && isClaudeMainTurnStart(event)
      && !(window === 'owned' && !ownedEnd && event.sessionId === nativeSessionId
        && parseTaskNotification(event) !== undefined)) return;
    if (start) {
      if (event.sessionId !== nativeSessionId) return;
      if (event.uuid && ownedUuids.has(event.uuid)) {
        if (window === 'historical') return;
        window = 'owned'; ownedEnd = false;
      } else {
        if (window !== undefined) return;
        window = 'historical'; historicalEnd = false;
      }
    }
    const duration = isClaudeTurnDurationEvent(event);
    const assistant = event.type === 'assistant';
    if ((assistant || duration) && event.sessionId !== nativeSessionId) return;
    if (window === undefined && (assistant || duration || isMainThreadApiRequestEvent(event)
      || event.type === 'user' || event.type === 'attachment')) return;
    if (window === 'owned') {
      replay.push(event);
      if (assistant) ownedEnd = isClaudeTurnTerminalEvent(event);
      else if (isMainThreadApiRequestEvent(event) || isClaudeStopHookContinuationEvent(event)) ownedEnd = false;
    }
    else if (window === 'historical') {
      if (assistant) historicalEnd = event.isApiErrorMessage !== true
        && event.message?.stop_reason === 'end_turn' && isClaudeTurnTerminalEvent(event);
      else if (isMainThreadApiRequestEvent(event) || isClaudeStopHookContinuationEvent(event)
        || (!start && event.type === 'user')
        || (event.type === 'attachment' && event.attachment?.type !== 'hook_non_blocking_error')) historicalEnd = false;
    }
    if (duration) {
      if (window === 'historical' && !historicalEnd) return;
      window = undefined; historicalEnd = false;
    }
  }
  return window === 'historical' ? undefined : replay;
}

// Bind each cursor to every complete line already delivered to the bridge.
// A partial line is intentionally uncommitted until its newline arrives.
const observationCursors = new WeakMap<ClaudeCapacityObservationProof, {
  prefix: ClaudeCapacityObservationProof; idleSignature?: string;
}>();
function observationFileSignature(file: Stats): string {
  return JSON.stringify([file.dev, file.ino, file.size, file.mtimeMs, file.ctimeMs]);
}

/** Read appended bytes through one proven fd. Nothing from a replacement
 * path or rewritten frozen prefix may reach attribution, even after attach.
 * The cursor advances only after the optional whole-batch validator returns;
 * validation errors propagate unchanged and leave the old offset retryable. */
export function readClaudeCapacityObservationAppend(proof: ClaudeCapacityObservationProof,
  fromOffset: number, validateEvents?: (events: readonly TranscriptEvent[]) => void): { events: TranscriptEvent[]; newOffset: number; pendingTail: string } {
  const { commit, ...batch } = readClaudeCapacityObservationAppendUncommitted(proof, fromOffset);
  validateEvents?.(batch.events);
  commit();
  return batch;
}

function readClaudeCapacityObservationAppendUncommitted(proof: ClaudeCapacityObservationProof,
  fromOffset: number): { events: TranscriptEvent[]; newOffset: number; pendingTail: string; commit: () => void } {
  const refuse = (): never => { throw new Error('Capacity observation transcript attribution proof changed'); };
  const cursor = observationCursors.get(proof);
  const prefix = cursor?.prefix ?? proof;
  if (fromOffset !== prefix.frontier) return refuse();
  // An unchanged idle file has no new bytes to attribute. Cache only a fully
  // validated, stable snapshot; writes (including same-size rewrites) invalidate
  // it via ctime/mtime, and replacement via inode. No transcript bytes are cached.
  try {
    const current = statSync(proof.path);
    if (current.isFile() && current.size === fromOffset
      && cursor?.idleSignature === observationFileSignature(current)) {
      return { events: [], newOffset: fromOffset, pendingTail: '', commit: () => {} };
    }
  } catch { return refuse(); }
  const consumed = readClaudeCapacityObservationPrefix(prefix);
  if (!consumed) return refuse();
  let fd: number | undefined;
  try {
    fd = openSync(proof.path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const before = fstatSync(fd);
    if (!before.isFile() || JSON.stringify([before.dev, before.ino]) !== proof.fileIdentity
      || before.size < fromOffset || before.size - fromOffset > 64 * 1024 * 1024) return refuse();
    const bytes = Buffer.alloc(before.size - fromOffset);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, fromOffset + offset);
      if (!count) return refuse();
      offset += count;
    }
    const frontier = bytes.lastIndexOf(10) + 1;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, frontier));
    const events: TranscriptEvent[] = [];
    for (const line of text.split('\n').slice(0, -1)) {
      if (!line) continue;
      const event = JSON.parse(line);
      if (!event || typeof event !== 'object' || Array.isArray(event)) return refuse();
      events.push(event);
    }
    const next = frontier ? { ...prefix, frontier: fromOffset + frontier,
      prefixHash: createHash('sha256').update(consumed).update(bytes.subarray(0, frontier)).digest('hex') } : prefix;
    const after = fstatSync(fd);
    if (JSON.stringify([after.dev, after.ino]) !== proof.fileIdentity || after.size < before.size
      || !readClaudeCapacityObservationPrefix(next)) return refuse();
    const pathAfter = statSync(proof.path);
    const stable = observationFileSignature(before) === observationFileSignature(after)
      && observationFileSignature(after) === observationFileSignature(pathAfter);
    return {
      events, newOffset: fromOffset + frontier, pendingTail: bytes.subarray(frontier).toString('utf8'),
      commit: () => {
        observationCursors.set(proof, { prefix: next, idleSignature: stable ? observationFileSignature(after) : undefined });
      },
    };
  } catch { return refuse(); }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Read a bounded, complete prefix of the exact native conversation. Only a
 * complete raw/validated transport-unwrapped value proves input identity.
 * Fingerprints, substring matches, queue notices and delivery ACKs do not. */
export function readClaudeCapacityObservation(row: Session, record: ExecutionCapacityRecord): ClaudeCapacityObservation | undefined {
  if (!row.cliConfigDir || !isAbsolute(row.cliConfigDir) || !row.workingDir || !isAbsolute(row.workingDir)
    || !row.cliSessionId || !/^[a-zA-Z0-9-]+$/.test(row.cliSessionId)) return;
  const inputs: CapacityObservationInput[] = [];
  const owners = new Map<string, CapacityObservationInput>();
  for (const request of record.inFlight) {
    const content = request.payload.content;
    if (typeof content !== 'string' || !normaliseForFingerprint(content) || !Number.isFinite(request.admittedAt)) return;
    const normalized = normaliseForFingerprint(content);
    // Two indistinguishable submissions cannot borrow one native user UUID.
    if (owners.has(normalized)) return;
    const input = { turnId: request.turnId, dispatchAttempt: request.dispatchAttempt,
      content, submittedAtMs: request.admittedAt };
    inputs.push(input); owners.set(normalized, input);
  }
  let fd: number | undefined;
  try {
    const path = resolveClaudeJsonlPath(row.cliSessionId, row.workingDir, row.cliConfigDir);
    if (!path) return;
    fd = openSync(path, 'r');
    const before = fstatSync(fd);
    if (!before.isFile() || before.size <= 0 || before.size > 64 * 1024 * 1024) return;
    const buffer = Buffer.alloc(before.size);
    let size = 0;
    while (size < buffer.length) {
      const read = readSync(fd, buffer, size, buffer.length - size, size);
      if (!read) return;
      size += read;
    }
    const frontier = buffer.lastIndexOf(10) + 1;
    if (!frontier) return;
    const prefix = buffer.subarray(0, frontier);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(prefix);
    const uuids = new Set<string>();
    let offset = 0;
    for (const line of text.split('\n')) {
      const lineOffset = offset; offset += Buffer.byteLength(line) + 1;
      if (!line) continue;
      const event = JSON.parse(line) as TranscriptEvent & { sessionId?: string };
      if (!event || typeof event !== 'object' || Array.isArray(event)) return;
      if (event.sessionId !== undefined && event.sessionId !== row.cliSessionId) return;
      if (event.isSidechain === true || !(isMeaningfulUserEvent(event)
        || isMeaningfulQueuedCommand(event) || isMidTurnAbsorbedQueuedCommand(event))) continue;
      if (!event.uuid || uuids.has(event.uuid)) return;
      uuids.add(event.uuid);
      const values = normaliseTranscriptFingerprintCandidateSet(extractTurnStartText(event)).exactCandidates;
      const matches = [...new Set(values.map(value => owners.get(value)).filter((value): value is CapacityObservationInput => !!value))];
      if (!matches.length) continue;
      const timestampMs = typeof event.timestamp === 'string' ? Date.parse(event.timestamp) : NaN;
      const owner = matches[0]!;
      if (matches.length !== 1 || owner.nativeUserProof
        || event.sessionId !== row.cliSessionId || !Number.isFinite(timestampMs)
        || timestampMs < owner.submittedAtMs - 5_000) return;
      owner.nativeUserProof = { uuid: event.uuid, timestampMs, transcriptOffset: lineOffset };
    }
    const identity = JSON.stringify([before.dev, before.ino]);
    const unchanged = (stat: Stats) => JSON.stringify([stat.dev, stat.ino]) === identity && stat.size >= frontier;
    const verify = Buffer.alloc(frontier);
    if (readSync(fd, verify, 0, frontier, 0) !== frontier || !verify.equals(prefix)) return;
    if (!unchanged(fstatSync(fd)) || !unchanged(statSync(path))) return;
    return { inputs, proof: { path, fileIdentity: identity, frontier,
      prefixHash: createHash('sha256').update(prefix).digest('hex') } };
  } catch { return; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Appends are allowed; rewriting the observed prefix or duplicating a whole
 * input is not. Every previously proved UUID must retain its exact identity. */
export function claudeCapacityObservationMatches(expected: ClaudeCapacityObservation,
  row: Session, record: ExecutionCapacityRecord): boolean {
  const current = readClaudeCapacityObservation(row, record);
  if (!current || current.proof.path !== expected.proof.path || current.proof.fileIdentity !== expected.proof.fileIdentity
    || current.proof.frontier < expected.proof.frontier || current.inputs.length !== expected.inputs.length) return false;
  let fd: number | undefined;
  try {
    fd = openSync(current.proof.path, 'r');
    const file = fstatSync(fd);
    if (JSON.stringify([file.dev, file.ino]) !== expected.proof.fileIdentity) return false;
    const bytes = Buffer.alloc(expected.proof.frontier);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length
      || createHash('sha256').update(bytes).digest('hex') !== expected.proof.prefixHash) return false;
    const after = statSync(current.proof.path);
    if (JSON.stringify([after.dev, after.ino]) !== expected.proof.fileIdentity || after.size < expected.proof.frontier) return false;
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
  return expected.inputs.every((input, index) => {
    const next = current.inputs[index]!;
    return input.turnId === next.turnId && input.dispatchAttempt === next.dispatchAttempt
      && input.content === next.content && input.submittedAtMs === next.submittedAtMs
      && (!input.nativeUserProof || JSON.stringify(input.nativeUserProof) === JSON.stringify(next.nativeUserProof));
  });
}
