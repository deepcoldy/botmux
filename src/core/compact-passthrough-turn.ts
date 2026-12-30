/**
 * Tracking for a `/compact` passthrough turn — the round that must not stay
 * "working" forever.
 *
 * `/compact` reaches the CLI as a raw passthrough. It is NOT one of the
 * local-only commands ({@link ./local-passthrough-turn.js} settles those at the
 * next prompt-ready edge), because it does reach the model: Claude compacts
 * the conversation and rewrites its transcript. Nothing in the transcript is an
 * assistant reply, so the turn never produced output and no ordinary terminal
 * ever arrived — the reply card stayed in "working" until the next user turn
 * superseded it (and after a daemon restart it surfaced as a failed task).
 *
 * The completion evidence is a pair of Claude hooks: PreCompact (the start)
 * and SessionStart with `source=compact` (the end). This module owns the
 * pending state between them; the worker settles the turn when the end signal
 * arrives, or fails it when the end signal never does.
 */
import { isCompactCommandContent } from './passthrough-commands.js';
import { isClaudeFamilyCliId } from '../adapters/cli/types.js';
import { isHumanInboundTurnId } from './reply-target.js';

export interface PendingCompactPassthroughTurn {
  readonly turnId: string;
  readonly dispatchAttempt?: number;
  /** The CLI generation the `/compact` was written into. */
  readonly cliSpawnGeneration: number;
  readonly armedAtMs: number;
  /**
   * True for a human inbound round (owns a reply card and gets a terminal).
   * False for the daemon's own maintenance rounds (`auto-compact:…`), which are
   * kept in the FIFO order only: their completion is announced by the daemon's
   * status/notice card, so consuming one must not emit a worker terminal.
   */
  readonly human: boolean;
}

export interface CompactPassthroughEligibility {
  readonly content: string;
  /** An explicit turn identity; never synthesised. */
  readonly turnId?: string;
  /** The CLI that received the write. */
  readonly cliId?: string;
  /** Remote backends own their own turn lifecycle. */
  readonly isRemoteBackend: boolean;
  /** Framed runners speak a different protocol and never run a raw `/compact`. */
  readonly runnerFramedInput: boolean;
}

/**
 * Whether a raw `/compact` write reaches a CLI that reports the compaction
 * lifecycle hooks. Turn identity / human-vs-maintenance is intentionally NOT
 * a gate here: maintenance rounds must occupy their FIFO position so the
 * completion signal is correlated with the right round.
 */
export function isCompactPassthroughSupported(input: CompactPassthroughEligibility): boolean {
  if (!input.turnId) return false;
  if (!isClaudeFamilyCliId(input.cliId)) return false;
  if (input.isRemoteBackend || input.runnerFramedInput) return false;
  return isCompactCommandContent(input.content);
}

/**
 * Whether this raw input is a HUMAN `/compact` whose reply card the worker may
 * settle on the compaction-complete signal.
 *
 * Only the `/compact` command itself qualifies. A passthrough that answers with
 * content (`/review`, `/code-review`, `/security-review`, `/btw`, custom
 * commands) must never be mistaken for "the compaction finished" — it has its
 * own reply and its own terminal.
 *
 * The round must additionally belong to a HUMAN inbound turn:
 *  - a user's own `/compact` (typed in the topic) carries a real Lark message
 *    id, and that round's card is the one that hangs in "working" today;
 *  - the daemon's own maintenance rounds (`auto-compact:…`,
 *    `auto-compact:idle:…`) are synthetic ids. They are announced by the
 *    daemon's own status/notice messages and must not gain a second terminal
 *    of their own — but they are still armed as silent FIFO markers (see
 *    {@link isCompactPassthroughSupported}) so a maintenance compact queued
 *    ahead of a human one consumes the first completion signal.
 *
 * And the CLI must be Claude-family: only those CLIs report the compact
 * lifecycle hooks (PreCompact + SessionStart `source=compact`). A Codex
 * `/compact` has no such signal, so tracking it would only add a spurious
 * timeout failure.
 */
export function isCompactPassthroughTurnEligible(input: CompactPassthroughEligibility): boolean {
  return isCompactPassthroughSupported(input) && isHumanInboundTurnId(input.turnId);
}

const MAX_PENDING_COMPACT_PASSTHROUGHS = 8;

/**
 * The pending `/compact` turns of one worker process.
 *
 * Invariants:
 *  - at most one entry per `(turnId, dispatchAttempt)`;
 *  - entries from an older CLI generation are never settled by a newer
 *    generation's completion signal;
 *  - an entry that another path already settled is dropped without a second
 *    terminal.
 */
export class CompactPassthroughTurnTracker {
  private pending: PendingCompactPassthroughTurn[] = [];

  /** Arm a pending `/compact` turn. Returns entries displaced by the
   *  defensive bound so the worker can terminally settle them as ambiguous. */
  arm(entry: PendingCompactPassthroughTurn): PendingCompactPassthroughTurn[] {
    this.pending = this.pending.filter(item =>
      item.cliSpawnGeneration === entry.cliSpawnGeneration
      && !(item.turnId === entry.turnId && item.dispatchAttempt === entry.dispatchAttempt));
    this.pending.push(entry);
    if (this.pending.length <= MAX_PENDING_COMPACT_PASSTHROUGHS) return [];
    return this.pending.splice(0, this.pending.length - MAX_PENDING_COMPACT_PASSTHROUGHS);
  }

  /** Discard every pending entry (CLI exit, restart, backend teardown). */
  clear(): void {
    this.pending = [];
  }

  /** Drop one exact turn if another path settled or retired it early. */
  drop(turnId: string, dispatchAttempt?: number): void {
    this.pending = this.pending.filter(item =>
      !(item.turnId === turnId && item.dispatchAttempt === dispatchAttempt));
  }

  peek(): readonly PendingCompactPassthroughTurn[] {
    return this.pending;
  }

  /**
   * Consume the turn the compaction-complete signal closes.
   *
   * Claude compacts one request at a time, so the completion signal belongs to
   * the OLDEST pending round: the CLI's input queue is FIFO. Settling the
   * oldest only (instead of every pending round) keeps a second, still-queued
   * `/compact` waiting for its own completion signal.
   *
   * Only entries of the live CLI generation are eligible, and only when no
   * other path already settled them — a duplicate terminal must not be
   * published twice. Entries of a dead generation are dropped.
   */
  takeCompleted(ctx: {
    cliSpawnGeneration: number;
    alreadySettled: (turnId: string, dispatchAttempt?: number) => boolean;
  }): PendingCompactPassthroughTurn[] {
    if (this.pending.length === 0) return [];
    const alive: PendingCompactPassthroughTurn[] = [];
    let completed: PendingCompactPassthroughTurn | undefined;
    for (const item of this.pending) {
      if (completed) { alive.push(item); continue; }
      if (item.cliSpawnGeneration !== ctx.cliSpawnGeneration) continue;
      if (ctx.alreadySettled(item.turnId, item.dispatchAttempt)) continue;
      completed = item;
    }
    this.pending = alive;
    return completed ? [completed] : [];
  }

  /**
   * Consume the turns that waited longer than the bound without a completion
   * signal. They are settled by the caller as failed.
   */
  takeExpired(nowMs: number, timeoutMs: number): PendingCompactPassthroughTurn[] {
    if (this.pending.length === 0) return [];
    const alive: PendingCompactPassthroughTurn[] = [];
    const expired: PendingCompactPassthroughTurn[] = [];
    for (const item of this.pending) {
      if (nowMs - item.armedAtMs >= timeoutMs) expired.push(item);
      else alive.push(item);
    }
    this.pending = alive;
    return expired;
  }
}
