import type { DaemonSession } from './types.js';

/** In-memory queue state kept in a cycle-free module so both worker-pool card
 *  snapshots and the close guard observe the exact same queued command. */
export interface QueuedCardCommand {
  /** Position in the bot's button list and its fingerprint at click time. The
   *  command itself is re-read from live config when it is delivered. */
  index: number;
  digest: string;
  label: string;
  operatorOpenId?: string;
  operatorUnionId?: string;
  cardMessageId?: string;
  /** The card's root_id (the chat id on a chat-scope card). */
  rootId?: string;
  /** The botmux session the click was made against; a DaemonSession that now
   *  carries another session forgets the entry silently. */
  sessionId: string;
  /** The native conversation the click was made in; another conversation in
   *  between drops the entry. Unknown at click time ⇒ not checked. */
  nativeSessionId?: string;
}

const queued = new WeakMap<DaemonSession, QueuedCardCommand>();

export function getQueuedCardCommand(ds: DaemonSession): QueuedCardCommand | undefined {
  return queued.get(ds);
}

export function setQueuedCardCommand(
  ds: DaemonSession,
  entry: QueuedCardCommand,
): QueuedCardCommand | undefined {
  const previous = queued.get(ds);
  queued.set(ds, entry);
  return previous;
}

export function hasQueuedCardCommand(ds: DaemonSession): boolean {
  return queued.has(ds);
}

export function removeQueuedCardCommand(ds: DaemonSession): QueuedCardCommand | undefined {
  const previous = queued.get(ds);
  queued.delete(ds);
  return previous;
}

export function deleteQueuedCardCommand(ds: DaemonSession): void {
  queued.delete(ds);
}
