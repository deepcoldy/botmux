/** Attribution expiry is not native completion. A retired Auto owner can be
 * released only by a later native terminal or accepted root OSC idle/done.
 * A new input, native start, working/blocked report or generation invalidates
 * that proof; repeating the same retirement must not erase a valid terminal. */
export class TraexRetiredOwnerIdleGate {
  private owner: { turnId: string; generation: number; completed: boolean; rootCompleted: boolean } | undefined;

  retire(turnId: string, generation: number): void {
    if (this.owner?.turnId === turnId && this.owner.generation === generation) return;
    this.owner = { turnId, generation, completed: false, rootCompleted: false };
  }

  noteCompleted(generation: number): void {
    if (this.owner?.generation === generation) this.owner.completed = true;
  }

  noteRootCompleted(generation: number): void {
    if (this.owner?.generation === generation) this.owner.rootCompleted = true;
  }

  noteAggregateIdle(generation: number): void {
    if (this.owner?.generation === generation && this.owner.rootCompleted) this.owner.completed = true;
  }

  invalidate(generation: number): void {
    if (this.owner?.generation === generation) {
      this.owner.completed = false;
      this.owner.rootCompleted = false;
    }
  }

  canRelease(turnId: string, generation: number): boolean {
    return this.owner?.turnId === turnId && this.owner.generation === generation && this.owner.completed;
  }
}
