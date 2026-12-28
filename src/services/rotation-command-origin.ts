/**
 * Worker-side causality tracker binding a Lark-originated raw session-rotation
 * command (e.g. Pi `/new`, `/clone`, `/import <path>`; Antigravity `/new`) to
 * the exact native rotation event it actually triggered.
 *
 * Design invariants (fail-closed):
 *  1. Arm ONLY at the actual PTY write boundary (`deliverRawInput` after every
 *     deferral, refusal, reconciliation, and authority gate has passed), never
 *     at IPC receipt (`case 'raw_input'`).
 *  2. Arm ONLY commands that can actually rotate the active CLI (`pi` or
 *     `antigravity`). Bare `/import`, `/resume`, `/fork`, `/clear`, and
 *     argument-bearing `/new` are never armed.
 *  3. Cancel immediately on write error (including `SubmissionWriteError` with
 *     `recoveryFailureReason`) or adopt write-fence mismatch (`sent = false`),
 *     and disarm when the CLI positively proves it stayed on the prior session.
 *  4. Consume FIFO, one-shot per observed rotation, checking CLI match, spawn
 *     generation, 30s TTL, Pi `session_start` reason match, and outgoing
 *     session/rollout identity. Any mismatch, saturation, or missing owner
 *     fails closed to `{ supersededByLocal: true }`.
 */

export type RawSessionRotationCliId = 'pi' | 'antigravity';
export type RawSessionRotationCommandKind = 'new' | 'clone' | 'import';

export const SESSION_ROTATION_ORIGIN_WINDOW_MS = 30_000;
export const MAX_ARMED_ROTATION_ORIGINS = 8;

export interface ArmedSessionRotationOrigin {
  readonly id: number;
  readonly cliId: RawSessionRotationCliId;
  readonly commandKind: RawSessionRotationCommandKind;
  readonly turnId?: string;
  readonly armedAtMs: number;
  readonly cliSpawnGeneration: number;
  readonly previousSessionId?: string;
  readonly previousRolloutPath?: string;
}

export interface SessionRotationSupersededMeta {
  supersededByTurnId?: string;
  supersededByLocal?: true;
}

/**
 * Classify whether a raw slash command written to `cliId`'s PTY actually
 * triggers a native session/conversation rotation. Returns `undefined` for
 * selector-only, usage-only, non-rotating, multiline, or foreign-CLI commands.
 */
export function classifyRawSessionRotationCommand(
  cliId: string | undefined,
  content: string | undefined,
): RawSessionRotationCommandKind | undefined {
  if (!cliId || typeof content !== 'string') return undefined;
  const trimmed = content.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return undefined;
  const firstToken = trimmed.split(/\s+/, 1)[0]?.toLowerCase() ?? '';
  const hasArgs = trimmed.length > firstToken.length;
  if (cliId === 'pi') {
    if (firstToken === '/new' && !hasArgs) return 'new';
    if (firstToken === '/clone' && !hasArgs) return 'clone';
    // Match `isPiSessionSwitchRawCommand`: bare `/import` only prints usage;
    // `/resume` and `/fork` open interactive selectors without rotating alone.
    if (firstToken === '/import' && hasArgs) return 'import';
    return undefined;
  }
  if (cliId === 'antigravity') {
    if (firstToken === '/new' && !hasArgs) return 'new';
    return undefined;
  }
  return undefined;
}

/** Whether an observed native rotation reason matches the armed command kind. */
export function rotationReasonMatchesCommandKind(
  cliId: RawSessionRotationCliId,
  commandKind: RawSessionRotationCommandKind,
  observedReason: string | undefined,
): boolean {
  const normalized = observedReason?.trim().toLowerCase();
  if (cliId === 'pi') {
    if (!normalized) return true;
    return normalized === commandKind;
  }
  return !normalized || normalized === 'new';
}

/**
 * Resolve worker `turn_terminal` superseded metadata for a turn retired by a
 * single observed rotation event whose claimed origin is `origin`.
 */
export function resolveRotationSupersededMeta(
  origin: Pick<ArmedSessionRotationOrigin, 'turnId' | 'armedAtMs'> | undefined,
  retiredTurnId?: string,
  retiredMarkTimeMs?: number,
): SessionRotationSupersededMeta {
  if (origin
    && origin.turnId
    && (retiredTurnId === undefined || origin.turnId !== retiredTurnId)
    && (retiredMarkTimeMs === undefined || origin.armedAtMs >= retiredMarkTimeMs)) {
    return { supersededByTurnId: origin.turnId };
  }
  return { supersededByLocal: true as const };
}

export class SessionRotationOriginTracker {
  private entries: ArmedSessionRotationOrigin[] = [];
  private saturated = false;
  private nextId = 0;

  private prune(now: number, cliSpawnGeneration: number): void {
    this.entries = this.entries.filter(
      entry => entry.cliSpawnGeneration === cliSpawnGeneration
        && now - entry.armedAtMs <= SESSION_ROTATION_ORIGIN_WINDOW_MS,
    );
  }

  /** Arm a rotation-capable raw command right at its PTY write boundary.
   *  Returns a cancellation handle, or `undefined` if saturated (fail-closed). */
  arm(input: {
    cliId: RawSessionRotationCliId;
    commandKind: RawSessionRotationCommandKind;
    turnId?: string;
    armedAtMs: number;
    cliSpawnGeneration: number;
    previousSessionId?: string;
    previousRolloutPath?: string;
  }): number | undefined {
    this.prune(input.armedAtMs, input.cliSpawnGeneration);
    if (this.saturated || this.entries.length >= MAX_ARMED_ROTATION_ORIGINS) {
      this.saturated = true;
      return undefined;
    }
    const id = ++this.nextId;
    this.entries.push({
      id,
      cliId: input.cliId,
      commandKind: input.commandKind,
      ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
      armedAtMs: input.armedAtMs,
      cliSpawnGeneration: input.cliSpawnGeneration,
      ...(input.previousSessionId !== undefined ? { previousSessionId: input.previousSessionId } : {}),
      ...(input.previousRolloutPath !== undefined ? { previousRolloutPath: input.previousRolloutPath } : {}),
    });
    return id;
  }

  /** Cancel an armed entry when its PTY write threw, lost its adopt fence, or was not accepted. */
  cancel(id: number | undefined): void {
    if (id === undefined) return;
    this.entries = this.entries.filter(entry => entry.id !== id);
  }

  /**
   * Disarm armed entries that are positively proven NOT to have rotated the
   * CLI (e.g. Pi returned to an idle prompt still on `previousSessionId` with
   * no newer `session_start`, or Antigravity confirmed a later submit landed
   * in the same `previousRolloutPath`).
   */
  disarmUnrotated(opts: {
    cliId: RawSessionRotationCliId;
    cliSpawnGeneration: number;
    currentSessionId?: string;
    currentRolloutPath?: string;
    maxArmedAtMs?: number;
    observedRotationAtMs?: number;
  }): void {
    const normalizedCurrentSid = opts.currentSessionId?.trim().toLowerCase();
    this.entries = this.entries.filter(entry => {
      if (entry.cliSpawnGeneration !== opts.cliSpawnGeneration) return false;
      if (entry.cliId !== opts.cliId) return true;
      if (opts.maxArmedAtMs !== undefined && entry.armedAtMs > opts.maxArmedAtMs) return true;
      if (opts.observedRotationAtMs !== undefined && opts.observedRotationAtMs >= entry.armedAtMs) {
        return true;
      }
      const sameSessionId = !!normalizedCurrentSid
        && !!entry.previousSessionId
        && entry.previousSessionId.trim().toLowerCase() === normalizedCurrentSid;
      const sameRolloutPath = !!opts.currentRolloutPath
        && !!entry.previousRolloutPath
        && entry.previousRolloutPath === opts.currentRolloutPath;
      const bothUnbound = !entry.previousSessionId && !entry.previousRolloutPath
        && !normalizedCurrentSid && !opts.currentRolloutPath;
      return !(sameSessionId || sameRolloutPath || bothUnbound);
    });
  }

  /**
   * Claim the FIFO armed command that caused one observed rotation event.
   * Always consumes at most one entry (one-shot) and returns `undefined` on
   * empty queue, saturation, expiry, generation mismatch, reason mismatch, or
   * outgoing session/rollout mismatch so callers fail closed to local origin.
   */
  consumeForRotation(opts: {
    cliId: RawSessionRotationCliId;
    cliSpawnGeneration: number;
    now: number;
    reason?: string;
    previousRolloutPath?: string;
    previousSessionId?: string;
  }): ArmedSessionRotationOrigin | undefined {
    this.prune(opts.now, opts.cliSpawnGeneration);
    if (this.saturated) return undefined;
    const idx = this.entries.findIndex(entry => entry.cliId === opts.cliId);
    if (idx < 0) return undefined;
    const [entry] = this.entries.splice(idx, 1);
    if (!entry) return undefined;
    if (opts.now < entry.armedAtMs) return undefined;
    if (!rotationReasonMatchesCommandKind(opts.cliId, entry.commandKind, opts.reason)) {
      return undefined;
    }
    if (entry.previousRolloutPath && opts.previousRolloutPath
      && entry.previousRolloutPath !== opts.previousRolloutPath) {
      return undefined;
    }
    if (entry.previousSessionId && opts.previousSessionId
      && entry.previousSessionId.trim().toLowerCase() !== opts.previousSessionId.trim().toLowerCase()) {
      return undefined;
    }
    return entry;
  }

  peek(): readonly ArmedSessionRotationOrigin[] {
    return this.entries;
  }

  reset(): void {
    this.entries = [];
    this.saturated = false;
  }
}
