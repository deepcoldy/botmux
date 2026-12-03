import { isLocalCliCommand } from './passthrough-commands.js';

export interface LocalPassthroughEligibility {
  readonly content: string;
  readonly turnId?: string;
  readonly followUpContent?: string;
  readonly followUpTurnId?: string;
  readonly isRemoteBackend: boolean;
  readonly runnerFramedInput: boolean;
}

/**
 * Decide whether an accepted `raw_input` passthrough turn should settle as
 * `completed` (`outputDisposition: 'nothing_to_send'`) once the interactive
 * CLI returns to an idle prompt.
 *
 * Strictly bounded to:
 *  - an explicit `turnId` (never synthesises a turn identity);
 *  - known local-only CLI commands ({@link isLocalCliCommand}, e.g. `/clear`,
 *    `/new`, `/model`, `/cost`, `/effort`, …) — model-invoking passthroughs
 *    (`/compact`, `/review`, `/btw`, `/goal`, custom skills/commands) never match;
 *  - interactive local TUI backends (remote backends such as mojo/riff and
 *    framed runners own their own turn lifecycle);
 *  - not sharing `turnId` with a bundled `followUpContent` (the follow-up owns
 *    that turnId's real model execution).
 */
export function isLocalPassthroughTurnEligible(input: LocalPassthroughEligibility): boolean {
  if (!input.turnId) return false;
  if (input.isRemoteBackend || input.runnerFramedInput) return false;
  if (input.followUpContent && (!input.followUpTurnId || input.followUpTurnId === input.turnId)) {
    return false;
  }
  return isLocalCliCommand(input.content);
}

export interface PendingLocalPassthroughTurn {
  readonly turnId: string;
  readonly dispatchAttempt?: number;
  readonly cliSpawnGeneration: number;
  readonly command: string;
}

export interface LocalPassthroughSettleContext {
  readonly cliSpawnGeneration: number;
  /** True when a real model/argv turn is still starting or running on this CLI
   *  (e.g. spawnArgvInitialPromptBusy, structured lifecycle block, or open
   *  transcript turn). Local passthroughs wait until that model turn closes. */
  readonly hasActiveModelTurn: boolean;
  /** True if this exact `(turnId, dispatchAttempt)` was already settled by
   *  another path (write failure, exit, external terminal). */
  readonly alreadySettled: (turnId: string, dispatchAttempt?: number) => boolean;
}

const MAX_PENDING_LOCAL_PASSTHROUGHS = 16;

/**
 * Tracks accepted local-only `raw_input` passthrough turns (e.g. `/clear`,
 * `/model`, `/cost`) between successful PTY delivery and the subsequent
 * genuine `prompt_ready` edge.
 *
 * Local commands write no assistant reply to the transcript (and `/clear`
 * rotates Claude's transcript altogether), so without this tracker their
 * `turn_execution_started` never receives a matching `turn_terminal` and
 * unified reply cards remain stuck in "working · 0.0s" indefinitely.
 */
export class LocalPassthroughTurnTracker {
  private pending: PendingLocalPassthroughTurn[] = [];

  /** Arm only AFTER the literal PTY write succeeds (`onAccepted`). Failed or
   *  refused writes must never arm an entry. Returns entries displaced by the
   *  defensive bound so the worker can terminally settle them as ambiguous;
   *  accepted turns must never disappear silently from the lifecycle. */
  arm(entry: PendingLocalPassthroughTurn): PendingLocalPassthroughTurn[] {
    this.pending = this.pending.filter(item =>
      item.cliSpawnGeneration === entry.cliSpawnGeneration
      && !(item.turnId === entry.turnId && item.dispatchAttempt === entry.dispatchAttempt));
    this.pending.push(entry);
    if (this.pending.length <= MAX_PENDING_LOCAL_PASSTHROUGHS) return [];
    return this.pending.splice(0, this.pending.length - MAX_PENDING_LOCAL_PASSTHROUGHS);
  }

  /** Discard all pending entries (CLI exit, restart, backend teardown). */
  clear(): void {
    this.pending = [];
  }

  /** Drop one exact turn if another path settled or retired it early. */
  drop(turnId: string, dispatchAttempt?: number): void {
    this.pending = this.pending.filter(item =>
      !(item.turnId === turnId && item.dispatchAttempt === dispatchAttempt));
  }

  peek(): readonly PendingLocalPassthroughTurn[] {
    return this.pending;
  }

  /**
   * Consume and return the exact local passthrough turns eligible to settle at
   * a genuine `prompt_ready` edge.
   *
   * Safety invariants:
   *  - Entries from older `cliSpawnGeneration`s are always discarded so a
   *    replacement CLI's readiness never settles a dead process's command.
   *  - Entries already settled elsewhere are dropped without re-emitting.
   *  - While `hasActiveModelTurn` is true, remaining current-generation entries
   *    stay pending until the real model turn closes and the prompt is idle.
   */
  takeReadyToSettle(ctx: LocalPassthroughSettleContext): PendingLocalPassthroughTurn[] {
    if (this.pending.length === 0) return [];
    const alive: PendingLocalPassthroughTurn[] = [];
    for (const item of this.pending) {
      if (item.cliSpawnGeneration !== ctx.cliSpawnGeneration) continue;
      if (ctx.alreadySettled(item.turnId, item.dispatchAttempt)) continue;
      alive.push(item);
    }
    if (ctx.hasActiveModelTurn) {
      this.pending = alive;
      return [];
    }
    this.pending = [];
    return alive;
  }
}
