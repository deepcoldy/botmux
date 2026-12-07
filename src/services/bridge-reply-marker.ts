import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import {
  buildBridgeSendMarkerContent,
  type BridgeSendMarker,
} from './bridge-fallback-gate.js';
import { recordCrossChatFollowThreadBinding } from './cross-chat-follow-thread-store.js';

export interface RecordBridgeReplyMarkerInput {
  attachmentsExpected?: number;
  deliveryReceipt?: BridgeSendMarker['deliveryReceipt'];
  dataDir: string;
  /** The worker session whose turn produced the visible delivery. */
  sessionId: string;
  sentAtMs: number;
  messageId?: string;
  deliveryId?: string;
  deliveryKind: NonNullable<BridgeSendMarker['deliveryKind']>;
  content: string;
  responseKind?: BridgeSendMarker['responseKind'];
  taskDelivery?: BridgeSendMarker['taskDelivery'];
  turnId?: string;
  dispatchAttempt?: number;
  terminalCarrier?: BridgeSendMarker['terminalCarrier'];
  replyCardResponseKind?: BridgeSendMarker['replyCardResponseKind'];
  terminalIndependent?: true;
  targetChatId?: string;
  targetRootMessageId?: string;
  targetSessionId?: string;
  dispatchRootId?: string;
  crossChatFollowThread?: BridgeSendMarker['crossChatFollowThread'];
  followThreadEpoch?: BridgeSendMarker['followThreadEpoch'];
}

export type BridgeReplyMarkerSnapshot = Omit<BridgeSendMarker,
  'sessionId' | 'sentAtMs' | 'messageId' | 'turnId'>;

export type RecordBridgeReplyMarkerSnapshotInput = BridgeReplyMarkerSnapshot & {
  dataDir: string;
  sessionId: string;
  sentAtMs: number;
  messageId?: string;
  turnId?: string;
};

const heldBridgeReplyMarkerLocks = new Set<string>();

function persistBridgeReplyMarker(
  dataDir: string,
  sessionId: string,
  marker: BridgeSendMarker,
): BridgeSendMarker {
  return withBridgeReplyMarkerLock(dataDir, sessionId, () => {
    const markerDir = join(dataDir, 'turn-sends');
    if (!existsSync(markerDir)) mkdirSync(markerDir, { recursive: true });
    appendFileSync(join(markerDir, `${sessionId}.jsonl`), `${JSON.stringify(marker)}\n`);
    recordCrossChatFollowThreadBinding(dataDir, sessionId, marker);
    return marker;
  });
}

/** Restore the exact persisted content fingerprint/preview and delivery metadata
 * without retaining the full response body in the catch-up ledger. */
export function recordBridgeReplyMarkerSnapshot(
  input: RecordBridgeReplyMarkerSnapshotInput,
): BridgeSendMarker {
  const { dataDir, sessionId, sentAtMs, messageId, turnId, ...snapshot } = input;
  return persistBridgeReplyMarker(dataDir, sessionId, {
    ...snapshot,
    sessionId,
    sentAtMs,
    ...(messageId ? { messageId } : {}),
    ...(turnId ? { turnId } : {}),
  });
}

/**
 * Append one successful, user-visible CLI delivery to the owning worker's
 * bridge journal. Callers deliberately invoke this only after the provider or
 * dispatch relay has acknowledged the delivery. The file is per source
 * session; destination overrides are metadata, never the attribution key.
 */
function buildBridgeReplyMarker(input: RecordBridgeReplyMarkerInput): BridgeSendMarker {
  return {
    sentAtMs: input.sentAtMs,
    sessionId: input.sessionId,
    deliveryKind: input.deliveryKind,
    ...(input.attachmentsExpected !== undefined ? { attachmentsExpected: input.attachmentsExpected } : {}),
    ...(input.deliveryReceipt ? { deliveryReceipt: input.deliveryReceipt } : {}),
    ...(input.messageId ? { messageId: input.messageId } : {}),
    ...(input.deliveryId ? { deliveryId: input.deliveryId } : {}),
    ...(input.responseKind ? { responseKind: input.responseKind } : {}),
    ...(input.taskDelivery ? { taskDelivery: input.taskDelivery } : {}),
    ...(input.turnId ? { turnId: input.turnId } : {}),
    ...(input.dispatchAttempt !== undefined ? { dispatchAttempt: input.dispatchAttempt } : {}),
    ...(input.terminalCarrier ? { terminalCarrier: input.terminalCarrier } : {}),
    ...(input.replyCardResponseKind ? { replyCardResponseKind: input.replyCardResponseKind } : {}),
    ...(input.terminalIndependent ? { terminalIndependent: true } : {}),
    ...(input.targetChatId ? { targetChatId: input.targetChatId } : {}),
    ...(input.targetRootMessageId ? { targetRootMessageId: input.targetRootMessageId } : {}),
    ...(input.targetSessionId ? { targetSessionId: input.targetSessionId } : {}),
    ...(input.dispatchRootId ? { dispatchRootId: input.dispatchRootId } : {}),
    ...(input.crossChatFollowThread ? { crossChatFollowThread: input.crossChatFollowThread } : {}),
    ...(input.followThreadEpoch ? { followThreadEpoch: input.followThreadEpoch } : {}),
    ...buildBridgeSendMarkerContent(input.content),
  };
}

export function recordBridgeReplyMarker(input: RecordBridgeReplyMarkerInput): BridgeSendMarker {
  return persistBridgeReplyMarker(input.dataDir, input.sessionId, buildBridgeReplyMarker(input));
}

/** Merge late aggregate evidence into the existing physical message identity.
 * The early primary and its final receipt are one journal entry, never two
 * competing turns. Attachment messages retain their own independent entries. */
export function upsertBridgeReplyMarker(input: RecordBridgeReplyMarkerInput): BridgeSendMarker {
  const marker = buildBridgeReplyMarker(input);
  if (!marker.messageId) return persistBridgeReplyMarker(input.dataDir, input.sessionId, marker);
  return withBridgeReplyMarkerLock(input.dataDir, input.sessionId, () => {
    const path = join(input.dataDir, 'turn-sends', `${input.sessionId}.jsonl`);
    const content = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const retained: string[] = [];
    let merged: BridgeSendMarker | undefined;
    let insertAt = -1;
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      let existing: BridgeSendMarker | undefined;
      try { existing = JSON.parse(line) as BridgeSendMarker; } catch { /* retain malformed rows verbatim */ }
      if (existing && existing.turnId === marker.turnId && existing.messageId === marker.messageId
        && existing.responseKind === marker.responseKind) {
        if (insertAt < 0) insertAt = retained.length;
        merged = { ...merged, ...existing };
      } else retained.push(line);
    }
    merged = { ...merged, ...marker };
    if (insertAt < 0) retained.push(JSON.stringify(merged));
    else retained.splice(insertAt, 0, JSON.stringify(merged));
    atomicWriteFileSync(path, `${retained.join('\n')}\n`, { mode: 0o600, durable: true, followTargetSymlink: false });
    recordCrossChatFollowThreadBinding(input.dataDir, input.sessionId, merged);
    return merged;
  });
}

/** Serialize a marker existence check with its subsequent append, including
 *  replay paths where PID advancement is forbidden or the PID lock failed. */
export function withBridgeReplyMarkerLock<T>(dataDir: string, sessionId: string, fn: () => T): T {
  const directory = join(dataDir, 'turn-sends');
  if (!existsSync(directory)) mkdirSync(directory, { recursive: true });
  const lockPath = join(directory, `${sessionId}.jsonl`);
  // Existing has+append callers already hold this lock. Reenter only within
  // this synchronous process turn; the outermost call owns the real file lock.
  if (heldBridgeReplyMarkerLocks.has(lockPath)) return fn();
  heldBridgeReplyMarkerLocks.add(lockPath);
  try { return withFileLockSync(lockPath, fn); }
  finally { heldBridgeReplyMarkerLocks.delete(lockPath); }
}

/** Exact delivery identity used by replay/recovery before appending a marker.
 * The caller normally holds the PID-marker lock, so the check and subsequent
 * append serialize with other senders of the same turn. */
export function hasBridgeReplyMarker(input: {
  dataDir: string;
  sessionId: string;
  turnId: string | undefined;
  messageId: string | undefined;
  responseKind?: BridgeSendMarker['responseKind'];
}): boolean {
  if (!input.turnId || !input.messageId) return false;
  const path = join(input.dataDir, 'turn-sends', `${input.sessionId}.jsonl`);
  if (!existsSync(path)) return false;
  try {
    for (const line of readFileSync(path, 'utf-8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const marker = JSON.parse(line) as BridgeSendMarker;
        if (typeof marker.sentAtMs !== 'number') continue;
        if (marker.turnId === input.turnId && marker.messageId === input.messageId
          && (input.responseKind === undefined || marker.responseKind === input.responseKind)) return true;
      } catch { /* skip malformed lines, matching the worker reader */ }
    }
  } catch { /* an unreadable journal cannot prove prior publication */ }
  return false;
}
