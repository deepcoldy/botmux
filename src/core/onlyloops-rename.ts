interface Target { cliSessionId?: string; forkSession?: boolean; adoptMode?: boolean }

/** Worker-local intent. A startup thread hint is not proof of a loaded ACP session. */
export class OnlyLoopsRename {
  private intent?: { title: string; id?: string; fork: boolean };
  private binding?: { id: string; generation: number };

  queue(title: string, cfg: Target) {
    this.intent = cfg.adoptMode ? undefined : { title, id: cfg.cliSessionId, fork: !!cfg.forkSession };
  }

  // Observe the old identity before the worker commits a new thread ID.
  thread(id: string, cfg: Target, generation: number, bound: boolean) {
    const p = this.intent;
    if (p?.fork && cfg.forkSession && cfg.cliSessionId === p.id && id !== p.id) {
      this.intent = { title: p.title, id, fork: false };
    } else if (p && !p.fork && !p.id && !cfg.cliSessionId && !cfg.forkSession) {
      p.id = id;
    } else if (p && (p.id !== id || p.fork !== !!cfg.forkSession)) this.intent = undefined;
    if (bound) this.binding = { id, generation };
  }

  ready(cfg: Target, generation: number) {
    const p = this.intent;
    return !!p && !p.fork && !cfg.forkSession && !cfg.adoptMode && !!p.id && p.id === cfg.cliSessionId
      && this.binding?.generation === generation && this.binding.id === p.id;
  }

  take(cfg: Target, generation: number) {
    if (!this.ready(cfg, generation)) return;
    const p = this.intent!;
    this.intent = undefined;
    return { title: p.title, id: p.id! };
  }
}
