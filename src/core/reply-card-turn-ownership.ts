/**
 * Runtime ownership of the session's reply-card turn. This is deliberately
 * separate from ds.currentTurnId: recovery and retry entries can take over the
 * reply card without replacing the daemon's IM message cursor.
 */
import type { DaemonSession } from './types.js';

interface ReplyCardTurnOwner {
  turnId: string;
  epoch: number;
}

const owners = new WeakMap<DaemonSession, ReplyCardTurnOwner>();

export function noteReplyCardTurnOwner(ds: DaemonSession, turnId: string): void {
  const previous = owners.get(ds);
  if (previous?.turnId === turnId) return;
  owners.set(ds, { turnId, epoch: (previous?.epoch ?? 0) + 1 });
}

/** Fall back to the IM cursor after a restart, before any in-memory turn start. */
export function currentReplyCardTurnId(ds: DaemonSession): string | undefined {
  return owners.get(ds)?.turnId ?? ds.currentTurnId;
}

export function replyCardTurnOwnership(ds: DaemonSession): { turnId: string | undefined; epoch: number } {
  const owner = owners.get(ds);
  return { turnId: owner?.turnId ?? ds.currentTurnId, epoch: owner?.epoch ?? 0 };
}
