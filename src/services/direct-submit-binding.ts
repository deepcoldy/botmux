import { randomUUID } from 'node:crypto';

/**
 * Conservative worker-side binding between direct terminal submissions and
 * synthesized `local-*` transcript turns.
 *
 * A single unambiguous submission observed before a local turn can bind to it.
 * Multiple not-yet-attributed submissions are ambiguous and bind to nothing;
 * old transcript history cannot consume a newer pending submission. The daemon
 * still checks the submission's own session-local order before clearing a limit.
 */
export class DirectSubmitBindingTracker {
  private pending?: { id: string; atMs: number; ambiguous: boolean };
  private readonly byTurnId = new Map<string, string>();

  constructor(private readonly maxBindings = 256) {}

  startSubmission(atMs: number): string {
    const id = randomUUID();
    this.noteSubmission(id, atMs);
    return id;
  }

  noteSubmission(id: string, atMs: number): void {
    if (!id || id.length > 128 || !Number.isFinite(atMs)) return;
    if (!this.pending) {
      this.pending = { id, atMs, ambiguous: false };
      return;
    }
    if (this.pending.id === id) return; // duplicate transport observation
    // Two unattributed submissions are ambiguous; the worker avoids emitting
    // independent IDs for the Web+hook views of one physical submission.
    this.pending = { id, atMs, ambiguous: true };
  }

  bindLocalTurn(turnId: string, startedAtMs: number, liveObservation: boolean): void {
    const pending = this.pending;
    if (!liveObservation || !pending || !turnId || !Number.isFinite(startedAtMs)) return;
    // The transcript pipeline explicitly classifies live vs replayed batches.
    // A strictly older record is still rejected; an equal-ms LIVE turn is valid.
    if (startedAtMs < pending.atMs) return;
    this.pending = undefined;
    if (pending.ambiguous) return;
    this.byTurnId.delete(turnId);
    this.byTurnId.set(turnId, pending.id);
    while (this.byTurnId.size > this.maxBindings) {
      const oldest = this.byTurnId.keys().next().value;
      if (oldest === undefined) break;
      this.byTurnId.delete(oldest);
    }
  }

  /** A managed transcript turn disproves pending direct-turn attribution. */
  noteManagedTurn(): void {
    this.pending = undefined;
  }

  takeForTerminal(turnId: string): string | undefined {
    const id = this.byTurnId.get(turnId);
    this.byTurnId.delete(turnId);
    return id;
  }
}
