import { CodexBridgeQueue, codexBridgeEventRolloutOffset, type CodexPendingTurn } from './codex-bridge-queue.js';
import { splitCodexEventsByCutoff, type CodexBridgeEvent } from './codex-transcript.js';
import { clearBridgeTurnJournal, readBridgeTurnJournal, selectRestorableBridgeTurns, writeBridgeTurnJournal, type BridgeTurnJournalEntry, type DoubaoExportJournalState } from './bridge-turn-journal.js';

/** Persist attribution only. Recovery never re-submits input to the CLI.
 * Durable deliveries have a separate recovery owner and are excluded. */
export function checkpointCodexAdoptTurns(
  path: string,
  rolloutPath: string,
  queue: CodexBridgeQueue,
  offsetAtMark: number = 0,
  persistNativeUserProof = false,
  antigravityCursor?: BridgeTurnJournalEntry['antigravityCursor'],
  doubaoExportForTurn?: (turn: CodexPendingTurn) => DoubaoExportJournalState | undefined,
): void {
  const previous = readBridgeTurnJournal(path);
  const safeOffsetAtMark = Number.isSafeInteger(offsetAtMark) && offsetAtMark >= 0
    ? offsetAtMark
    : 0;
  // Peek order is drainage order (a started successor moves ahead of passed
  // marks), not submission order. Persist by the monotonic mark order so equal
  // millisecond timestamps still restore the original FIFO after a restart.
  const queued = queue.peek().slice().sort((left, right) => {
    const leftOrder = left.markOrder ?? left.markTimeMs ?? Number.MAX_SAFE_INTEGER;
    const rightOrder = right.markOrder ?? right.markTimeMs ?? Number.MAX_SAFE_INTEGER;
    return leftOrder - rightOrder;
  });
  const entries = queued.flatMap(turn => {
    // A passed mark must survive as passed, with a post-successor cursor.
    // Restoring its old ordinary mark would either replay the successor or
    // steal a newer identical input; dropping it loses the late reply entirely.
    if (turn.isLocal || turn.dispatchAttempt !== undefined
      || turn.markTimeMs === undefined || !turn.contentFingerprint) return [];
    // Capture the cursor on the FIRST checkpoint for this pending turn. Later
    // checkpoints can run after its user/progress records were ingested, so
    // advancing the offset would make restart recovery skip the turn start.
    const prior = previous.find(entry => entry.turnId === turn.turnId
      && entry.dispatchAttempt === turn.dispatchAttempt
      && entry.jsonlPath === rolloutPath);
    const capturedOffset = turn.recoveryJsonlPathAtMark === rolloutPath
      && Number.isSafeInteger(turn.recoveryOffsetAtMark)
      && turn.recoveryOffsetAtMark! >= 0
      ? turn.recoveryOffsetAtMark
      : undefined;
    const passedBySuccessor = turn.passedBySuccessor ? {
      // A later checkpoint may observe more of the successor's terminal, but
      // a restored queue with no new rows must never move this floor backwards.
      replayFloorMs: Math.max(
        prior?.passedBySuccessor?.replayFloorMs ?? 0,
        queue.transcriptEventTimeUpperBound() ?? turn.markTimeMs,
      ),
    } : undefined;
    const supersededTurnIds = turn.supersededTurns
      ?.filter(identity => identity.dispatchAttempt === undefined)
      .map(identity => identity.turnId);
    // A terminal can remain queued until delivery. Empty polls or another
    // mark must not checkpoint beyond it and erase the successor's replay.
    const nativeUserProof = persistNativeUserProof && turn.started && turn.nativeUserProof
      ? turn.finalText !== undefined ? prior?.nativeUserProof
        : { ...turn.nativeUserProof, trajectoryOffset: safeOffsetAtMark }
      : undefined;
    const doubaoExport = nativeUserProof
      ? turn.finalText !== undefined ? prior?.doubaoExport : doubaoExportForTurn?.(turn)
      : undefined;
    const originalOffset = prior?.offsetAtMark ?? capturedOffset;
    let offsetAtMark = turn.passedBySuccessor
      ? safeOffsetAtMark
      : originalOffset ?? safeOffsetAtMark;
    if (nativeUserProof && turn.finalText === undefined && !turn.passedBySuccessor) {
      // Only Doubao opts into native proof. Its assignment is already bound,
      // so only attributed tool rows need recovery before trajectoryOffset.
      // A later poll can echo the same prompt. Keep the first owned row across
      // checkpoints and reattaches, even when a new queue sees later progress.
      const pinned = prior?.nativeUserProof?.uuid === nativeUserProof.uuid
        && prior.offsetAtMark < prior.nativeUserProof.trajectoryOffset;
      if (!pinned) {
        const first = queue.firstProgressOffset(turn, rolloutPath);
        offsetAtMark = first !== undefined && first >= (originalOffset ?? 0) && first < safeOffsetAtMark
          ? first : safeOffsetAtMark;
      }
    }
    const currentCursor = antigravityCursor?.transcriptPath === rolloutPath
      && antigravityCursor.transcriptFileIdentity
      ? antigravityCursor
      : undefined;
    // Ordinary pending marks keep the cursor captured WITH their original
    // offset. Advancing only the cursor would filter the pending USER_INPUT on
    // a shrunk-file restore. A passed successor deliberately advances both.
    // A legacy prior without a cursor must not acquire a late one after its
    // native input was already consumed.
    const pinnedCursor = turn.passedBySuccessor
      ? currentCursor ?? prior?.antigravityCursor
      : prior ? prior.antigravityCursor : currentCursor;
    // Released-orphan identities are monotonic provenance, not offset/replay
    // evidence: a release may be learned after this turn's first checkpoint
    // (summary-DB reconciliation runs on later quiet ticks). Refresh only the
    // identity field from the authoritative current driver set so every entry
    // in a checkpoint carries the same bounded list and the strict cursor
    // consensus at restore stays identical.
    const releasedIds = currentCursor?.releasedOrphanTaskIds?.length
      ? currentCursor.releasedOrphanTaskIds
      : pinnedCursor?.releasedOrphanTaskIds;
    const cursor = pinnedCursor && releasedIds?.length
      ? { ...pinnedCursor, releasedOrphanTaskIds: [...new Set(releasedIds)].slice(-256) }
      : pinnedCursor;
    return [{ turnId: turn.turnId, markTimeMs: turn.markTimeMs,
      ...(cursor ? { antigravityCursor: { ...cursor } } : {}),
      ...(nativeUserProof ? { nativeUserProof } : {}),
      ...(doubaoExport ? { doubaoExport } : {}),
      fingerprint: turn.contentFingerprint, jsonlPath: rolloutPath,
      ...(turn.inputTextHash ? { inputTextHash: turn.inputTextHash } : {}),
      ...(turn.wholeInputHash ? { wholeInputHash: turn.wholeInputHash } : {}),
      ...(passedBySuccessor ? { passedBySuccessor } : {}),
      ...(turn.linkRefMode ? { linkRefMode: turn.linkRefMode } : {}),
      ...(turn.sourceTurnId && supersededTurnIds?.length ? { mergedExecution: {
        sourceTurnId: turn.sourceTurnId,
        ...(turn.sourceSessionId ? { sourceSessionId: turn.sourceSessionId } : {}),
        supersededTurnIds,
      } } : {}),
      offsetAtMark }];
  });
  if (JSON.stringify(previous) === JSON.stringify(entries)) return;
  if (entries.length === 0) clearBridgeTurnJournal(path);
  else writeBridgeTurnJournal(path, entries);
}

/** Mark only scheduled wake→terminal chains as recovery-live. Ordinary journal
 *  marks keep their existing timestamp/passed-mark rules, while the Antigravity
 *  sidecar may replay a missed cron whose native timestamp precedes attach. */
function partitionScheduledRecoveryEvents(
  events: readonly CodexBridgeEvent[],
  fromOffset: number,
  reanchored: boolean,
  timeFloorMs: number,
): { live: Set<CodexBridgeEvent>; preFrontier: Set<CodexBridgeEvent>; recoveredStartUuids: Set<string> } {
  const live = new Set<CodexBridgeEvent>();
  const preFrontier = new Set<CodexBridgeEvent>();
  const recoveredStartUuids = new Set<string>();
  let scheduledState: 'none' | 'live' | 'pre-frontier' = 'none';
  for (const event of events) {
    const offset = codexBridgeEventRolloutOffset(event);
    const afterFrontier = reanchored || (offset !== undefined ? offset >= fromOffset : event.timestampMs >= timeFloorMs);
    if (event.kind === 'user') {
      scheduledState = 'none';
      continue;
    }
    if (event.kind === 'scheduled_turn_start') {
      if (afterFrontier) {
        scheduledState = 'live';
        if (event.uuid) recoveredStartUuids.add(event.uuid);
      } else {
        scheduledState = 'pre-frontier';
      }
    }
    if (afterFrontier && (event.kind === 'scheduled_task_created' || event.kind === 'scheduled_task_retired')) {
      live.add(event);
    }
    if (scheduledState === 'live') {
      live.add(event);
      if (event.kind === 'assistant_final' || event.kind === 'turn_aborted') scheduledState = 'none';
    } else if (scheduledState === 'pre-frontier') {
      preFrontier.add(event);
      if (event.kind === 'assistant_final' || event.kind === 'turn_aborted') scheduledState = 'none';
    }
  }
  return { live, preFrontier, recoveredStartUuids };
}

/** Called only on the first adopted Codex attach in a worker generation.
 * Keep old completed turns behind the watermark, but replay the persisted
 * pending input so its future terminal still belongs to the original message.
 * Historical thinking is omitted; new progress can open a fresh bubble. */
export function restoreCodexAdoptTurns(
  path: string, rolloutPath: string, queue: CodexBridgeQueue,
  events: readonly CodexBridgeEvent[], cutoffMs: number, nowMs = Date.now(),
  opts: { transcriptReanchored?: boolean; scheduledRecoveryFromOffset?: number } = {},
): { history: CodexBridgeEvent[]; live: CodexBridgeEvent[]; restored: number; recoveredScheduledTurnUuids?: ReadonlySet<string> } {
  // New pre-attach inputs stay in place behind the restored marks. A duplicate
  // message belongs to this generation, including any durable delivery attempt.
  const existing = new Set(queue.peek().map(turn => turn.turnId));
  const entries = selectRestorableBridgeTurns(readBridgeTurnJournal(path), { currentJsonlPath: rolloutPath, nowMs })
    .flatMap(entry => !existing.has(entry.turnId) && Number.isFinite(entry.markTimeMs) && entry.markTimeMs <= nowMs
      && typeof entry.fingerprint === 'string' && entry.fingerprint.length > 0
      ? [{ ...entry, fingerprint: entry.fingerprint }] : []);
  queue.restorePendingTurns(entries);
  const replayCutoff = Math.min(cutoffMs, ...entries.map(entry => entry.markTimeMs - 5_000));
  const scheduledPartition = opts.scheduledRecoveryFromOffset !== undefined
    ? partitionScheduledRecoveryEvents(events, opts.scheduledRecoveryFromOffset, opts.transcriptReanchored === true, replayCutoff)
    : undefined;
  const scheduledLive = scheduledPartition?.live ?? new Set<CodexBridgeEvent>();
  const scheduledPreFrontier = scheduledPartition?.preFrontier ?? new Set<CodexBridgeEvent>();
  const recoveredScheduledTurnUuids = scheduledPartition && scheduledPartition.recoveredStartUuids.size > 0
    ? scheduledPartition.recoveredStartUuids
    : undefined;
  const passed = entries.filter(entry => entry.passedBySuccessor !== undefined);
  if (passed.length === 0) {
    if (opts.scheduledRecoveryFromOffset === undefined) {
      const { history, live } = splitCodexEventsByCutoff(events, replayCutoff);
      return { history, live: live.filter(event => event.kind !== 'cot' || event.timestampMs >= cutoffMs), restored: entries.length };
    }
    const history: CodexBridgeEvent[] = [];
    const live: CodexBridgeEvent[] = [];
    for (const event of events) {
      const ordinaryLive = !scheduledPreFrontier.has(event)
        && event.timestampMs >= replayCutoff
        && (event.kind !== 'cot' || event.timestampMs >= cutoffMs);
      if (scheduledLive.has(event) || ordinaryLive) live.push(event);
      else history.push(event);
    }
    return {
      history,
      live,
      restored: entries.length,
      ...(recoveredScheduledTurnUuids ? { recoveredScheduledTurnUuids } : {}),
    };
  }

  // Split-live recovery reads the whole rollout, unlike baseline-existing's
  // byte-ranged drain. Apply the journal's byte frontier here too, or a passed
  // mark restored alone would replay its already-delivered successor as local.
  // Stable Codex replay events carry explicit offsets; raw <path>:<offset> ids
  // provide the same evidence. The timestamp floor covers synthetic/legacy
  // events without either form, but never overrides a newer append-only offset.
  const offsets = entries.map(entry => entry.offsetAtMark);
  const byteFloor = !opts.transcriptReanchored && offsets.every(offset => Number.isSafeInteger(offset) && offset >= 0)
    ? Math.min(...offsets) : undefined;
  const passedFloorMs = Math.max(...passed.map(entry => entry.passedBySuccessor!.replayFloorMs));
  const onlyPassed = passed.length === entries.length;
  const history: CodexBridgeEvent[] = [];
  const live: CodexBridgeEvent[] = [];
  for (const event of events) {
    const offset = codexBridgeEventRolloutOffset(event);
    const beforeByteFloor = byteFloor !== undefined && offset !== undefined && offset < byteFloor;
    const beforePassedTime = onlyPassed && (byteFloor === undefined || offset === undefined)
      && event.timestampMs <= passedFloorMs;
    if (scheduledPreFrontier.has(event)) history.push(event);
    else if (!scheduledLive.has(event)
      && (beforeByteFloor || beforePassedTime || event.timestampMs < replayCutoff)) history.push(event);
    else if (event.kind !== 'cot' || event.timestampMs >= cutoffMs || scheduledLive.has(event)) live.push(event);
    else history.push(event);
  }
  return {
    history,
    live,
    restored: entries.length,
    ...(recoveredScheduledTurnUuids ? { recoveredScheduledTurnUuids } : {}),
  };
}
