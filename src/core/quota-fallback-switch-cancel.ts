import type { ChildProcess } from 'node:child_process';
import type { DaemonSession } from './types.js';

export interface CancelQuotaFallbackSwitchOptions {
  worker?: ChildProcess;
  turnId?: string;
  cancelledByMessageId?: string;
}

export interface StopCancelEligibilityOptions {
  effectiveCliId: string;
  isRemoteRunner: boolean;
  isRemoteCli: boolean;
  isRemoteBackend: boolean;
  isSessionTransferring: boolean;
}

/**
 * Whether a `/stop` command targeting `ds` is eligible to cancel an in-flight
 * uncommitted quota fallback chain switch (mirrors command-handler `/stop`
 * guards so unsupported/pending-fork/transferring commands never cancel).
 */
export function canStopCancelQuotaFallbackSwitch(
  ds: DaemonSession,
  opts: StopCancelEligibilityOptions,
): boolean {
  if (opts.isSessionTransferring) return false;
  if (!ds.worker || ds.worker.killed) return false;
  if (ds.session.pendingForkSession && opts.effectiveCliId === 'antigravity') return false;
  if (opts.isRemoteRunner || opts.isRemoteCli || opts.isRemoteBackend) return false;
  if (opts.effectiveCliId !== 'codex-app' && ds.initConfig?.codexRpcInput === true) return false;
  return true;
}

/**
 * Mark an uncommitted same-bot quota fallback chain switch as cancelled by an
 * admitted stop or turn-interrupt action. Keeps the in-flight ownership latch
 * intact until `runSwitch` observes the cancellation and settles cleanly, so a
 * duplicate limit event in the same window cannot launch a replacement switch.
 */
export function cancelQuotaFallbackChainSwitch(
  ds: DaemonSession,
  opts?: CancelQuotaFallbackSwitchOptions,
): boolean {
  const active = ds.quotaFallbackChainSwitch;
  if (!active || active.committed || active.cancelled) return false;
  const worker = opts?.worker ?? ds.worker;
  if (!worker || active.worker !== worker) return false;
  if (opts?.turnId !== undefined && active.sourceTurnId !== opts.turnId) return false;
  if (ds.lastCliInputTurnId !== active.sourceTurnId) return false;
  active.cancelled = true;
  if (opts?.cancelledByMessageId) {
    ds.quotaFallbackChainSwitchCancelledMessageId = opts.cancelledByMessageId;
  }
  return true;
}

/**
 * Consume the pre-admission cancel marker for a `/stop` message id once the
 * command runs inside `handleCommand`.
 */
export function consumeCancelledQuotaFallbackSwitchMessageId(
  ds: DaemonSession,
  messageId: string | undefined,
): boolean {
  if (!messageId || ds.quotaFallbackChainSwitchCancelledMessageId !== messageId) return false;
  ds.quotaFallbackChainSwitchCancelledMessageId = undefined;
  return true;
}
