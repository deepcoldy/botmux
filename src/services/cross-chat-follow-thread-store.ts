import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BridgeSendMarker } from './bridge-fallback-gate.js';
import { withFileLockSync } from '../utils/file-lock.js';

const DIRECTORY = '.dashboard-secret.cross-chat-follow-thread';

/** Host-authoritative follow bindings. This directory is included in
 * hostAuthorityPaths so sandboxed CLIs cannot read, forge, or reopen it through
 * a deeper user grant. Host CLI / host relay writers do not need daemon IPC. */
export function crossChatFollowThreadDir(dataDir: string): string {
  return join(dataDir, DIRECTORY);
}

export function crossChatFollowThreadPath(dataDir: string, sessionId: string): string {
  return join(crossChatFollowThreadDir(dataDir), `${sessionId}.jsonl`);
}

export function effectiveCrossChatFollowThreadMode(input: {
  targetChatId: string;
  sourceChatId: string;
  noFollowThread: boolean;
  followThreadAt?: boolean;
  topLevel?: boolean;
  intoRootMessageId?: string;
  sourceScope?: 'thread' | 'chat';
  sourceRootMessageId?: string;
}): BridgeSendMarker['crossChatFollowThread'] {
  if (input.targetChatId !== input.sourceChatId) {
    return input.noFollowThread ? 'off' : 'at';
  }
  // Same-chat follow-thread is opt-in and only applies when a thread-scope
  // source session sends to another topic in the same chat (--top-level opens a
  // fresh topic; --into <otherRoot> targets another topic). Never self-bind the
  // session's own topic root, and keep plain same-chat --top-level broadcasts
  // unfollowed unless --follow-thread-at is explicitly passed.
  if (input.sourceScope === 'chat') return undefined;
  const targetsOtherSameChatTopic = input.intoRootMessageId
    ? input.intoRootMessageId !== input.sourceRootMessageId
    : input.topLevel === true;
  if (!targetsOtherSameChatTopic) return undefined;
  if (input.noFollowThread) return 'off';
  return input.followThreadAt ? 'at' : undefined;
}

interface FollowAtInput {
  dataDir: string;
  sessionId: string;
  sentAtMs: number;
  messageId: string;
  targetChatId: string;
  targetRootMessageId?: string;
  followThreadEpoch?: string;
  sourceTurnId?: string;
  dispatchId?: string;
}

/** Backfill a missing at binding after a replayed provider success. Existing
 * records for the same root are authoritative, including an off tombstone:
 * replay never re-enables follow or duplicates the original delivery. */
export function ensureCrossChatFollowThreadAtBinding(input: FollowAtInput): boolean {
  return writeFollowAt(input, 'replay');
}

/** A new dispatch advances the source turn and receipt, but cannot reopen
 * an explicit off, including one written while the provider was in flight. */
export function recordDispatchFollowThread(input: FollowAtInput): boolean {
  return writeFollowAt(input, 'dispatch');
}

function writeFollowAt(input: FollowAtInput, mode: 'dispatch' | 'replay'): boolean {
  const canonicalRoot = input.targetRootMessageId ?? input.messageId;
  const filePath = crossChatFollowThreadPath(input.dataDir, input.sessionId);
  try {
    mkdirSync(crossChatFollowThreadDir(input.dataDir), { recursive: true });
    return withFileLockSync(filePath, () => {
      let latest: BridgeSendMarker | undefined;
      let receiptExists = false;
      if (existsSync(filePath)) {
        for (const line of readFileSync(filePath, 'utf-8').split('\n')) {
          if (!line.trim()) continue;
          let record: BridgeSendMarker;
          try { record = JSON.parse(line) as BridgeSendMarker; } catch { continue; }
          if (record.sessionId === input.sessionId
            && record.deliveryKind === 'detoured_send'
            && record.targetChatId === input.targetChatId
            && record.followThreadEpoch === input.followThreadEpoch
            && (record.messageId === canonicalRoot || record.targetRootMessageId === canonicalRoot)) {
            if (record.messageId === input.messageId
              || (input.dispatchId !== undefined && record.deliveryId === input.dispatchId)) {
              receiptExists = true;
            }
            // Direct launches share a topic root even across distinct operations.
            if (mode === 'dispatch' && (input.dispatchId
              ? record.deliveryId === input.dispatchId
              : record.messageId === input.messageId)) return true;
            if (!record.followThreadAliasOnly) latest = record;
          }
        }
      }
      if (latest?.crossChatFollowThread === 'off') {
        // The off tombstone stays authoritative for routing. But a receipt that
        // lands during/after it still carries a parent->root mapping worth
        // keeping: persist it alias-only so a later explicit reopen can expand
        // an old parent to the root (e.g. after the topic root is withdrawn).
        // Alias markers are skipped by selection, so off is never weakened.
        if (receiptExists) return true;
        return appendCrossChatFollowThreadBindingUnlocked(input.dataDir, input.sessionId, {
          sentAtMs: input.sentAtMs,
          deliveryKind: 'detoured_send',
          messageId: input.messageId,
          ...(input.dispatchId ? { deliveryId: input.dispatchId } : {}),
          targetChatId: input.targetChatId,
          ...(input.targetRootMessageId ? { targetRootMessageId: input.targetRootMessageId } : {}),
          crossChatFollowThread: 'at',
          followThreadAliasOnly: true,
          followThreadEpoch: input.followThreadEpoch,
          ...(input.sourceTurnId ? { turnId: input.sourceTurnId } : {}),
        });
      }
      if (latest && mode === 'replay') {
        // The append order is authoritative for one canonical root. Never
        // revive a later off tombstone, replace an already-attributed binding,
        // or let an old receipt overwrite a newer send into the same root.
        if (latest.crossChatFollowThread !== 'at'
          || latest.sourceTurnId
          || !input.sourceTurnId
          || latest.messageId !== input.messageId) {
          return true;
        }
        // A legacy/replayed `at` for this exact provider receipt may be safely
        // enriched after upgrade. Append instead of rewriting the journal so a
        // crash cannot destroy the older routing record. Preserve the original
        // delivery timestamp and routing tuple: replay time is not send time,
        // and promoting it would let an older session outrank a later real send
        // to the same followed root.
        return appendCrossChatFollowThreadBindingUnlocked(input.dataDir, input.sessionId, {
          sentAtMs: latest.sentAtMs,
          deliveryKind: 'detoured_send',
          messageId: latest.messageId,
          targetChatId: latest.targetChatId,
          ...(latest.targetRootMessageId ? { targetRootMessageId: latest.targetRootMessageId } : {}),
          crossChatFollowThread: 'at',
          followThreadEpoch: latest.followThreadEpoch,
          turnId: input.sourceTurnId,
        });
      }
      return appendCrossChatFollowThreadBindingUnlocked(input.dataDir, input.sessionId, {
        sentAtMs: input.sentAtMs,
        deliveryKind: 'detoured_send',
        messageId: input.messageId,
        deliveryId: input.dispatchId,
        // Keep the parent → root mapping even when a newer dispatch already won.
        ...(latest && latest.sentAtMs >= input.sentAtMs ? { followThreadAliasOnly: true } : {}),
        targetChatId: input.targetChatId,
        ...(input.targetRootMessageId ? { targetRootMessageId: input.targetRootMessageId } : {}),
        crossChatFollowThread: 'at',
        followThreadEpoch: input.followThreadEpoch,
        turnId: input.sourceTurnId,
      });
    });
  } catch {
    return false;
  }
}

/** Restore routing metadata for an existing delivery without giving a late
 * upsert/replay the authority of a fresh send. Fresh first writes deliberately
 * use recordCrossChatFollowThreadBinding() and append unconditionally. Here a
 * newer decision for the same root always wins: an old at cannot revive an off,
 * and an old off cannot close a newer at. At recovery retains the established
 * same-receipt enrichment and off/timestamp guards in ensure*(). */
export function recoverCrossChatFollowThreadBinding(
  dataDir: string,
  sessionId: string,
  marker: BridgeSendMarker,
): boolean {
  if (marker.deliveryKind !== 'detoured_send' || !marker.crossChatFollowThread || !marker.targetChatId) return true;
  if (!marker.messageId && !marker.targetRootMessageId) return true;
  if (marker.crossChatFollowThread === 'at' && marker.messageId) {
    return ensureCrossChatFollowThreadAtBinding({
      dataDir, sessionId, sentAtMs: marker.sentAtMs, messageId: marker.messageId,
      targetChatId: marker.targetChatId,
      ...(marker.targetRootMessageId ? { targetRootMessageId: marker.targetRootMessageId } : {}),
      followThreadEpoch: marker.followThreadEpoch,
      sourceTurnId: marker.turnId,
    });
  }
  const canonicalRoot = marker.targetRootMessageId ?? marker.messageId;
  const filePath = crossChatFollowThreadPath(dataDir, sessionId);
  try {
    mkdirSync(crossChatFollowThreadDir(dataDir), { recursive: true });
    return withFileLockSync(filePath, () => {
      if (existsSync(filePath)) {
        for (const line of readFileSync(filePath, 'utf-8').split('\n')) {
          if (!line.trim()) continue;
          let record: BridgeSendMarker;
          try { record = JSON.parse(line) as BridgeSendMarker; } catch { continue; }
          if (record.sessionId === sessionId
            && record.deliveryKind === 'detoured_send'
            && record.targetChatId === marker.targetChatId
            && record.followThreadEpoch === marker.followThreadEpoch
            && (record.messageId === canonicalRoot || record.targetRootMessageId === canonicalRoot)) {
            // Any existing decision is authoritative against recovery. A fresh
            // off was already persisted before its provider effect; a late off
            // upsert/replay may only fill a completely missing root binding.
            return true;
          }
        }
      }
      return appendCrossChatFollowThreadBindingUnlocked(dataDir, sessionId, marker);
    });
  } catch {
    return false;
  }
}

export function persistCrossChatFollowThreadOffBeforeProvider(input: {
  dataDir: string;
  sessionId: string;
  targetChatId: string;
  targetRootMessageId: string;
  followThreadEpoch?: string;
}): void {
  const persisted = recordCrossChatFollowThreadBinding(input.dataDir, input.sessionId, {
    sentAtMs: Date.now(), deliveryKind: 'detoured_send', targetChatId: input.targetChatId,
    targetRootMessageId: input.targetRootMessageId, crossChatFollowThread: 'off',
    followThreadEpoch: input.followThreadEpoch,
  });
  if (!persisted) throw new Error('无法持久化 --no-follow-thread，已中止发送（未向飞书投递）');
}

/** Persist only the routing fields, never the bridge journal's content preview.
 * Returns false when a sandboxed direct writer cannot cross the host boundary.
 * Post-delivery callers ignore that result so a provider success is not repeated;
 * pre-provider off tombstones must instead abort before any external effect.
 * Never fall back to the CLI-writable turn-sends journal. */
function appendCrossChatFollowThreadBindingUnlocked(
  dataDir: string,
  sessionId: string,
  marker: BridgeSendMarker,
): boolean {
  const record: BridgeSendMarker = {
    sentAtMs: marker.sentAtMs,
    sessionId,
    deliveryKind: 'detoured_send',
    ...(marker.messageId ? { messageId: marker.messageId } : {}),
    ...(marker.deliveryId ? { deliveryId: marker.deliveryId } : {}),
    ...(marker.followThreadAliasOnly ? { followThreadAliasOnly: true } : {}),
    targetChatId: marker.targetChatId!,
    ...(marker.targetRootMessageId ? { targetRootMessageId: marker.targetRootMessageId } : {}),
    crossChatFollowThread: marker.crossChatFollowThread!,
    ...(marker.followThreadEpoch ? { followThreadEpoch: marker.followThreadEpoch } : {}),
    ...(marker.turnId ? { sourceTurnId: marker.turnId } : {}),
  };
  appendFileSync(crossChatFollowThreadPath(dataDir, sessionId), `${JSON.stringify(record)}\n`);
  return true;
}

export function recordCrossChatFollowThreadBinding(
  dataDir: string,
  sessionId: string,
  marker: BridgeSendMarker,
): boolean {
  if (marker.deliveryKind !== 'detoured_send' || !marker.crossChatFollowThread || !marker.targetChatId) return true;
  if (!marker.messageId && !marker.targetRootMessageId) return true;
  const filePath = crossChatFollowThreadPath(dataDir, sessionId);
  try {
    mkdirSync(crossChatFollowThreadDir(dataDir), { recursive: true });
    return withFileLockSync(filePath, () => appendCrossChatFollowThreadBindingUnlocked(dataDir, sessionId, marker));
  } catch {
    // The provider effect is already complete. A missing binding only disables
    // follow-up routing; it must never turn into a user-facing send failure.
    return false;
  }
}
