import type { ChildProcess } from 'node:child_process';

// Presence belongs to this process, even if a replacement serves the same session.
const watchingUntil = new WeakMap<ChildProcess, number>();

export function holdTerminalWakeForHandshake(worker: ChildProcess, until: number): void {
  if (!watchingUntil.has(worker)) watchingUntil.set(worker, until);
}

export function recordTerminalViewerPresence(worker: ChildProcess, connected: boolean): void {
  if (connected) watchingUntil.set(worker, Infinity);
  else watchingUntil.delete(worker);
}

export function terminalViewerHoldsWorker(worker: ChildProcess | null | undefined, now: number): boolean {
  return !!worker && (watchingUntil.get(worker) ?? 0) > now;
}
