import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync, statSync, type Stats } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { Session } from '../types.js';
import { resolveClaudeJsonlPath } from '../adapters/cli/claude-code.js';
import { BackgroundTaskTracker, backgroundTaskLaunches, backgroundTaskSettledIds,
  eventTimeMs, isClaudeMainTurnStart, isMidTurnAbsorbedQueuedCommand, isClaudeTurnTerminalEvent, type TranscriptEvent } from './claude-transcript.js';
import type { ExecutionCapacityRecord } from './execution-capacity.js';

/** Evidence for a stopped owned PTY only. It never authorizes input replay. */
export interface ClaudePtyTerminalProof {
  sessionDigest: string;
  path: string;
  fileIdentity: string;
}

function sessionDigest(session: Session): string {
  const { executionCapacity: _projection, ...rest } = session;
  return createHash('sha256').update(JSON.stringify(rest)).digest('hex');
}
function fileIdentity(stat: Stats): string {
  return JSON.stringify([stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
}

function eligible(session: Session | undefined, record: ExecutionCapacityRecord): session is Session {
  return !!session && session.sessionId === record.sessionId && session.status === 'active'
    && session.agentFrozen === true && session.backendType === 'pty' && session.cliId === 'claude-code'
    && !session.adoptedFrom && !session.persistentBackendTarget && !session.cliInstanceBinding
    && !!session.cliConfigDir && isAbsolute(session.cliConfigDir) && !!session.workingDir && isAbsolute(session.workingDir)
    && !!session.cliSessionId && /^[a-zA-Z0-9-]+$/.test(session.cliSessionId)
    && record.subject === undefined && record.spawnAttempted === true
    && !!record.workerPid && !!record.workerProcStart && record.workerGeneration !== undefined
    && session.workerGeneration === record.workerGeneration
    && (session.pid === undefined || session.pid === record.workerPid)
    && (session.pidProcStart === undefined || session.pidProcStart === record.workerProcStart)
    && record.pending.length === 0 && record.inFlight.length === 0 && (record.backgroundTasks ?? 0) > 0
    && !!session.lastTurn && !session.lastTurn.errorCode
    && (session.lastTurn.outcome === 'delivered' || session.lastTurn.outcome === 'no_output')
    && session.lastTurn.turnId === session.lastCliInputTurnId
    && Number.isFinite(session.lastTurn.startedAt) && Number.isFinite(session.lastTurn.at)
    && session.lastTurn.at >= session.lastTurn.startedAt!
    && !!session.lastMessageAt && Date.parse(session.lastMessageAt) <= session.lastTurn.at
    && session.ordinaryTurnRecovery?.status === 'completed'
    && session.ordinaryTurnRecovery.currentTurnId === session.lastTurn.turnId
    && !session.ordinaryTurnRecovery.queuedLogicalTurnIds?.length
    && !session.queued && !session.queuedActivationPending && !session.queuedActivationInput && !session.queuedActivationTail?.length
    && !session.pendingRepoSetup && !session.principalLaneQueuedTurns?.length && !session.xpiSharedCwdQueuedTurns?.length
    && !Object.keys(session.turnDeliveryBlocks ?? {}).length
    && !session.deploymentContinuation && !session.readonlyTaskContinuation;
}

/** Called only after a durable recovery fence and exact old-worker absence.
 * Read the complete native session, rejecting truncation/rotation, foreign
 * events and missing parents. The live task ID set at the settled main turn
 * must be individually stopped; monitor expiry alone is deliberately not proof.
 * Legacy/default profiles without a frozen path remain quarantined. */
export function proveClaudePtyTerminal(session: Session, record: ExecutionCapacityRecord): ClaudePtyTerminalProof | undefined {
  if (!eligible(session, record)) return undefined;
  let fd: number | undefined;
  try {
    const path = resolveClaudeJsonlPath(session.cliSessionId!, session.workingDir!, session.cliConfigDir!);
    if (!path) return undefined;
    fd = openSync(path, 'r');
    const before = fstatSync(fd);
    if (!before.isFile() || before.size === 0 || before.size > 64 * 1024 * 1024) return undefined;
    const bytes = readFileSync(fd);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (bytes.length !== before.size || !text.endsWith('\n')) return undefined;
    const identity = fileIdentity(before);
    const tracker = new BackgroundTaskTracker();
    const seen = new Set<string>();
    const stopped = new Set<string>();
    let heldAtTerminal: string[] | undefined;
    let sawMainTerminal = false;
    let afterTerminal = false;
    const cutoff = session.lastTurn!.at;
    for (const line of text.split('\n')) {
      if (!line) continue;
      const event = JSON.parse(line) as TranscriptEvent & { sessionId?: string; uuid?: string; parentUuid?: string | null };
      if (!event || typeof event !== 'object' || Array.isArray(event)) return undefined;
      if (event.sessionId !== undefined && event.sessionId !== session.cliSessionId) return undefined;
      if (event.isSidechain === true) continue;
      if (event.parentUuid && !seen.has(event.parentUuid)) return undefined;
      if (event.uuid && (seen.has(event.uuid) || (event.parentUuid === null && seen.size > 0))) return undefined;
      if (event.uuid) seen.add(event.uuid);
      const launches = backgroundTaskLaunches(event), stops = backgroundTaskSettledIds(event);
      if (sawMainTerminal && (isMidTurnAbsorbedQueuedCommand(event)
        || (event.type === 'queue-operation' && event.operation === 'enqueue' && !stops.length))) return undefined;
      const relevant = launches.length > 0 || stops.length > 0 || isClaudeMainTurnStart(event)
        || event.type === 'assistant' || event.type === 'queue-operation';
      const at = eventTimeMs(event);
      if (relevant && (at === undefined || event.sessionId !== session.cliSessionId)) return undefined;
      if (at !== undefined && at > cutoff && !afterTerminal) {
        heldAtTerminal = tracker.liveTaskIds(-Infinity);
        if (!sawMainTerminal || heldAtTerminal.length !== record.backgroundTasks
          || tracker.backgroundWait(-Infinity) !== heldAtTerminal.length) return undefined;
        afterTerminal = true;
      }
      if (afterTerminal) {
        if (relevant && at! <= cutoff) return undefined;
        if (launches.length || isClaudeMainTurnStart(event) || event.type === 'assistant') return undefined;
        for (const id of stops) stopped.add(id);
      } else if (isClaudeTurnTerminalEvent(event) && at !== undefined && at >= session.lastTurn!.startedAt!) {
        sawMainTerminal = true;
      }
      tracker.observe(event);
      if (afterTerminal && tracker.hasOpenMainTurn()) return undefined;
    }
    if (!heldAtTerminal?.length || heldAtTerminal.some(id => !stopped.has(id)) || tracker.liveTaskIds(-Infinity).length) return undefined;
    if (fileIdentity(fstatSync(fd)) !== identity || fileIdentity(statSync(path)) !== identity) return undefined;
    return Object.freeze({ sessionDigest: sessionDigest(session), path, fileIdentity: identity });
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Recheck the exact row and file at the ledger CAS, without rereading payloads. */
export function claudePtyTerminalProofMatches(proof: ClaudePtyTerminalProof, session: Session | undefined,
  record: ExecutionCapacityRecord): boolean {
  if (!eligible(session, record) || sessionDigest(session) !== proof.sessionDigest) return false;
  try { return fileIdentity(statSync(proof.path)) === proof.fileIdentity; } catch { return false; }
}
