/** Attribution expiry is not native completion. Positive native evidence may
 * arrive before that expiry, so the current owner/native cycle retains it for
 * retirement to adopt. Concrete writes bind the owner and exclude predecessor
 * native turns; a new input, native start or root working/blocked invalidates
 * proof. Child progress holds completion while retaining the root candidate. */
export class TraexRetiredOwnerIdleGate {
  private state: {
    generation: number;
    ownerTurnId?: string;
    retired: boolean;
    completed: boolean;
    rootCompleted: boolean;
    nativeBaseline?: number;
    rootCompletionBlocked: boolean;
  } | undefined;

  private current(generation: number, create = false) {
    if (this.state?.generation !== generation) {
      if (!create) return undefined;
      this.state = { generation, retired: false, completed: false, rootCompleted: false, rootCompletionBlocked: false };
    }
    return this.state;
  }

  beginOwner(input: { turnId: string; generation: number; nativeSequence: number; nativeTurnOpen: boolean }): void {
    this.state = {
      generation: input.generation,
      ownerTurnId: input.turnId,
      retired: false,
      completed: false,
      rootCompleted: false,
      nativeBaseline: input.nativeSequence,
      rootCompletionBlocked: input.nativeTurnOpen,
    };
  }

  retire(turnId: string, generation: number): void {
    const state = this.current(generation, true)!;
    if (state.ownerTurnId === turnId) {
      state.retired = true;
      return;
    }
    if (state.ownerTurnId !== undefined) {
      state.completed = false;
      state.rootCompleted = false;
      state.nativeBaseline = undefined;
      state.rootCompletionBlocked = false;
    }
    state.ownerTurnId = turnId;
    state.retired = true;
  }

  noteCompleted(generation: number, nativeSequence?: number): void {
    const state = this.current(generation, true)!;
    if (state.nativeBaseline !== undefined
      && (nativeSequence === undefined || nativeSequence <= state.nativeBaseline)) return;
    state.completed = true;
  }

  noteRootCompleted(generation: number): void {
    const state = this.current(generation, true)!;
    if (!state.rootCompletionBlocked) state.rootCompleted = true;
  }

  noteAggregateIdle(generation: number): void {
    const state = this.current(generation);
    if (state?.rootCompleted) state.completed = true;
  }

  noteNativeStarted(generation: number): void {
    const state = this.current(generation);
    if (state) {
      state.completed = false;
      state.rootCompleted = false;
      // A transcript-proven new native cycle supersedes a predecessor that was
      // open at the Botmux write. Aggregate OSC idle may now close this cycle.
      state.rootCompletionBlocked = false;
    }
  }

  holdForChild(generation: number): void {
    const state = this.current(generation);
    if (state) state.completed = false;
  }

  invalidate(generation: number): void {
    const state = this.current(generation);
    if (state) {
      state.completed = false;
      state.rootCompleted = false;
    }
  }

  canRelease(turnId: string, generation: number): boolean {
    const state = this.current(generation);
    return state?.ownerTurnId === turnId && state.retired && state.completed;
  }
}
