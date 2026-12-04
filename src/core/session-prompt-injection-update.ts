import { randomUUID } from 'node:crypto';
import type { Session } from '../types.js';
import type { DaemonSession } from './types.js';
import type { PromptInjection } from './prompt-injection.js';
import * as store from '../services/session-store.js';

export interface PromptInjectionUpdateItem {
  sessionId: string;
  title: string;
  mode: PromptInjection;
  status: 'pending' | 'retiring' | 'restarting' | 'applied' | 'failed' | 'unsupported';
  error?: string;
}

export interface PromptInjectionUpdateDeps {
  live(id: string): DaemonSession | undefined;
  unsupported(row: Session, mode: PromptInjection): string | undefined;
  idle(ds: DaemonSession): boolean;
  cold?(row: Session, ds: DaemonSession | undefined): boolean;
  ready(ds: DaemonSession, mode: PromptInjection): boolean;
  lock<T>(fn: () => Promise<T>): Promise<T>;
  coldUpdate(ds: DaemonSession, owns: () => boolean, commit: () => void): Promise<boolean>;
  error(error: unknown): void;
}

/** One owned store per daemon. Intent survives restarts; timers only wake the reconciler. */
export class SessionPromptInjectionUpdater {
  private pending = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;

  constructor(private readonly deps: PromptInjectionUpdateDeps) {}

  queue(mode: PromptInjection): PromptInjectionUpdateItem[] {
    const rows = store.listSessionsStrict();
    const { result } = store.mutateOwnedSessionsAtomically(rows.map(row => row.sessionId), fresh => {
      return [...fresh.values()].map(row => {
        const error = this.deps.unsupported(row, mode);
        if (error) return this.item(row, mode, 'unsupported', error);
        const prior = row.promptInjectionUpdate;
        if (prior && ['pending', 'retiring', 'restarting'].includes(prior.state) && prior.mode === mode) return this.item(row, mode, prior.state);
        const live = this.deps.live(row.sessionId);
        const cold = row.status === 'closed' || this.isCold(row, live);
        const recovering = !!prior?.resume && ['retiring', 'restarting'].includes(prior.state);
        const resume = !!live?.worker && !live.worker.killed || recovering;
        const applied = row.status === 'closed' || (cold && !recovering)
          || ((row.promptInjection ?? 'default') === mode && !recovering);
        row.promptInjectionUpdate = { id: randomUUID(), mode,
          state: applied ? 'applied' : cold && recovering ? 'retiring' : 'pending',
          resume: !applied && resume };
        if (applied) row.promptInjection = mode;
        const itemStatus: PromptInjectionUpdateItem['status'] = applied
          ? 'applied'
          : row.promptInjectionUpdate!.state === 'retiring' ? 'retiring' : 'pending';
        return this.item(row, mode, itemStatus);
      });
    }, { promptInjectionWrite: true });
    for (const item of result) if (['pending', 'retiring', 'restarting'].includes(item.status)) this.pending.add(item.sessionId);
    this.arm();
    return result;
  }

  resume(): void {
    for (const row of store.listSessionsStrict()) {
      if (row.promptInjectionUpdate && ['pending', 'retiring', 'restarting'].includes(row.promptInjectionUpdate.state)) this.pending.add(row.sessionId);
    }
    this.arm();
  }

  status(): PromptInjectionUpdateItem[] {
    return store.listSessionsStrict().filter(row => row.promptInjectionUpdate).map(row => {
      const update = row.promptInjectionUpdate!;
      return this.item(row, update.mode, update.state, update.error);
    });
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
  }

  async flush(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.deps.lock(async () => {
        for (const id of [...this.pending]) {
          try {
            const row = store.getSessionFresh(id);
            const update = row?.promptInjectionUpdate;
            if (!row || !update || !['pending', 'retiring', 'restarting'].includes(update.state)) { this.pending.delete(id); continue; }
            const owns = () => {
              const current = store.getSessionFresh(id)?.promptInjectionUpdate;
              return current?.id === update.id && ['pending', 'retiring', 'restarting'].includes(current.state);
            };
            const error = this.deps.unsupported(row, update.mode);
            if (error) {
              this.change(id, update.id, fresh => { fresh.promptInjectionUpdate!.state = 'failed'; fresh.promptInjectionUpdate!.error = error; });
              this.pending.delete(id);
              continue;
            }
            const commit = () => this.change(id, update.id, fresh => {
              fresh.promptInjection = update.mode;
              fresh.promptInjectionUpdate!.state = 'restarting';
            });
            const ds = this.deps.live(id);
            const finish = () => this.change(id, update.id, fresh => {
              fresh.promptInjection = update.mode;
              fresh.promptInjectionUpdate!.state = 'applied';
              fresh.promptInjectionUpdate!.resume = false;
            });
            if (row.status === 'closed' || (this.isCold(row, ds) && (!update.resume || row.locked === true || update.state === 'pending'))) finish();
            else if (update.state === 'restarting' && ds && this.deps.ready(ds, update.mode)) finish();
            else if (ds && row.locked !== true && ((!ds.worker && this.isCold(row, ds)) || (update.state !== 'restarting' && this.deps.idle(ds)))) {
              if (update.state === 'pending') this.change(id, update.id, fresh => { fresh.promptInjectionUpdate!.state = 'retiring'; });
              await this.deps.coldUpdate(ds, owns, commit);
              if (owns() && this.deps.ready(ds, update.mode)) finish();
            }
            if (!['pending', 'retiring', 'restarting'].includes(store.getSessionFresh(id)?.promptInjectionUpdate?.state ?? '')) this.pending.delete(id);
          } catch (error) { this.deps.error(error); }
        }
      });
    } catch (error) { this.deps.error(error); }
    finally { this.running = false; this.arm(); }
  }

  private change(id: string, expected: string, fn: (row: Session) => void): void {
    store.mutateOwnedSessionsAtomically([id], rows => {
      const row = rows.get(id)!;
      if (row.promptInjectionUpdate?.id !== expected || !['pending', 'retiring', 'restarting'].includes(row.promptInjectionUpdate.state)) throw new Error('prompt_injection_update_changed');
      fn(row);
    }, { promptInjectionWrite: true, nonblocking: true });
  }

  private isCold(row: Session, ds: DaemonSession | undefined): boolean {
    return !ds?.worker && (this.deps.cold?.(row, ds) ?? row.suspendedColdResume === true);
  }

  private arm(): void {
    if (!this.pending.size || this.timer || this.running) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, 1000);
    this.timer.unref?.();
  }

  private item(row: Session, mode: PromptInjection, status: PromptInjectionUpdateItem['status'], error?: string): PromptInjectionUpdateItem {
    return { sessionId: row.sessionId, title: row.title, mode, status, ...(error ? { error } : {}) };
  }
}
