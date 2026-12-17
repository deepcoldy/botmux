/** Attribution expiry is not native completion. A retired Auto owner can be
 * released only by a later native terminal or accepted root OSC idle/done.
 * A new input, native start or root working/blocked report invalidates proof.
 * Child progress holds completion while retaining the root terminal candidate;
 * a different generation or owner can never borrow that evidence. */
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

  holdForChild(generation: number): void {
    if (this.owner?.generation === generation) this.owner.completed = false;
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
