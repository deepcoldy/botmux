import type { ChildProcess } from 'node:child_process';
import type { DaemonSession } from './types.js';

export interface TerminalWakeHoldRequest {
  readonly holdMs: number;
  readonly token: symbol;
  /** The terminal caller clears this on every settle path, including timeouts. */
  active: boolean;
}

// Deferred queues may replay an earlier ordinary request instead of the terminal
// caller's own callback. This intent is the merge channel for that case. Unlike
// process presence below, it is consumed at attach and explicitly cancelled when
// the terminal request settles without one; token identity prevents an older
// request from cancelling a newer one for the same session.
const pendingWakeHolds = new WeakMap<DaemonSession, TerminalWakeHoldRequest>();

export function requestTerminalWakeHoldForFork(ds: DaemonSession, request: TerminalWakeHoldRequest): void {
  if (request.active) pendingWakeHolds.set(ds, request);
}

export function consumeTerminalWakeHoldForAttach(ds: DaemonSession): number | undefined {
  const request = pendingWakeHolds.get(ds);
  pendingWakeHolds.delete(ds);
  return request?.active ? request.holdMs : undefined;
}

export function cancelTerminalWakeHoldForFork(ds: DaemonSession, request: TerminalWakeHoldRequest): void {
  request.active = false;
  if (pendingWakeHolds.get(ds) === request) pendingWakeHolds.delete(ds);
}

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
