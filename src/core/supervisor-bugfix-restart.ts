import { withFileLock } from '../utils/file-lock.js';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type SupervisorExclusive = <T>(fn: () => Promise<T>) => Promise<T>;

/** The restart never entered the supervisor queue: no stop/start was issued,
 * so remediation must not spend its circuit-breaker budget. */
export class RestartNotStartedError extends Error {
  readonly code = 'RESTART_NOT_STARTED';
  readonly cause: unknown;
  constructor(cause: unknown) {
    super(`bugfix restart could not start: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'RestartNotStartedError';
    this.cause = cause;
  }
}

/** Serialize a bugfix auto-restart with host lifecycle commands and offline
 * protected-topic migrations. The file lock is deliberately acquired BEFORE
 * entering the supervisor's in-process exclusive queue: CLI lifecycle commands
 * hold the same file lock while waiting for that queue, so the reverse order
 * would let each side wait for the other. */
export async function runSupervisorBugfixRestart<T>(opts: {
  fleetLockTarget: string;
  exclusive: SupervisorExclusive;
  restart: () => Promise<T>;
}): Promise<T> {
  let entered = false;
  try {
    mkdirSync(dirname(opts.fleetLockTarget), { recursive: true });
    return await withFileLock(opts.fleetLockTarget, () => {
      entered = true;
      return opts.exclusive(opts.restart);
    });
  } catch (error) {
    if (!entered) throw new RestartNotStartedError(error);
    throw error;
  }
}
