import { resolve } from 'node:path';
import type { ScheduledTask } from '../types.js';
import { expandHomePath } from '../utils/working-dir.js';
import { logger } from '../utils/logger.js';
import { readSchedulePreconditionFile } from './schedule-precondition-file.js';
import { resolveSchedulePrecondition } from './schedule-precondition-store.js';
import { recoverRuntimeTaskRootBinding, scheduledWorkingDirSwapReason } from '../core/scheduler.js';
import {
  runSchedulePrecondition,
  SchedulePreconditionError,
} from './schedule-precondition-runner.js';

export type ScheduledTaskPreconditionOutcome = 'executed' | 'skipped' | 'deferred';

/** What the model dispatch actually did. `deferred` means the run never
 *  reached a session because a managed runtime handoff is still in progress;
 *  the caller must keep the run parked instead of recording an execution. */
export type ScheduledTaskDispatchResult = 'dispatched' | 'deferred' | void;

export type ScheduledTaskPreconditionStatus =
  | 'none'
  | 'disabled'
  | 'passed'
  | 'skipped'
  | 'error';

export interface ScheduledTaskPreconditionObservation {
  precondition: ScheduledTaskPreconditionStatus;
  additionalPrompt: boolean;
}

export type ScheduledTaskPreconditionObserver = (
  observation: ScheduledTaskPreconditionObservation,
) => void;

interface SchedulePreconditionGateDependencies {
  resolve: typeof resolveSchedulePrecondition;
  readFile: typeof readSchedulePreconditionFile;
  run: typeof runSchedulePrecondition;
  /** Defaults to the real authority-backed check even when a caller injects
   *  only the precondition stand-ins. */
  workingDirSwapReason?: typeof scheduledWorkingDirSwapReason;
  /** Replays an exact pending root transition before resolving its sidecar. */
  recoverRootBinding?: typeof recoverRuntimeTaskRootBinding;
}

const defaultDependencies: SchedulePreconditionGateDependencies = {
  resolve: resolveSchedulePrecondition,
  readFile: readSchedulePreconditionFile,
  run: runSchedulePrecondition,
  workingDirSwapReason: scheduledWorkingDirSwapReason,
  recoverRootBinding: recoverRuntimeTaskRootBinding,
};

function resolvePreconditionWorkingDir(workingDir: string): string {
  // Node and Bun both treat an empty spawn cwd as the current process directory.
  // Reject it before reading a file or starting Bash so a malformed task cannot
  // silently run in the daemon cwd.
  if (workingDir.trim().length === 0) {
    throw new SchedulePreconditionError(
      'spawn_failed',
      'Scheduled task precondition requires a non-empty task working directory',
    );
  }
  // Normal schedule directories use the same home expansion as ordinary model
  // sessions, then become absolute once so file lookup and Bash execution agree.
  return resolve(expandHomePath(workingDir));
}

function observePreconditionSafely(
  task: ScheduledTask,
  observer: ScheduledTaskPreconditionObserver | undefined,
  observation: ScheduledTaskPreconditionObservation,
): void {
  if (!observer) return;
  try {
    observer(observation);
  } catch (error) {
    logger.warn(
      `[scheduler] Precondition observer failed for task ${task.id}: `
      + `${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Execute a scheduled turn only after its daemon-owned Bash precondition passes.
 *
 * Resolution, live file reads, and Bash execution all happen before `execute`
 * is entered. A normal false result resolves as `skipped`; sidecar corruption,
 * unsafe file state, and operational Bash failures reject so the scheduler
 * records an error. Legacy tasks with no definition and explicitly-disabled
 * definitions call `execute` directly.
 */
export async function executeScheduledTaskWithPrecondition(
  task: ScheduledTask,
  effectiveAppId: string,
  execute: (additionalPrompt?: string) => Promise<ScheduledTaskDispatchResult>,
  dependencies: SchedulePreconditionGateDependencies = defaultDependencies,
  observer?: ScheduledTaskPreconditionObserver,
): Promise<ScheduledTaskPreconditionOutcome> {
  // First step of every fire, before anything spawns with task.workingDir as
  // cwd: the host-side precondition Bash (and its script file read) would
  // otherwise run inside a directory the agent swapped for a symlink to files
  // it planted. Same check executeScheduledTask repeats as defense in depth;
  // both are read-only.
  const swapped = (dependencies.workingDirSwapReason ?? scheduledWorkingDirSwapReason)(task);
  if (swapped) {
    logger.error(`[scheduler] refusing to fire: ${swapped}`);
    throw new Error(swapped);
  }
  let condition: ReturnType<typeof resolveSchedulePrecondition>;
  try {
    (dependencies.recoverRootBinding ?? recoverRuntimeTaskRootBinding)(task, effectiveAppId);
    condition = dependencies.resolve(task, effectiveAppId);
  } catch (error) {
    observePreconditionSafely(task, observer, {
      precondition: 'error',
      additionalPrompt: false,
    });
    throw error;
  }

  if (condition.kind === 'none') {
    observePreconditionSafely(task, observer, {
      precondition: 'none',
      additionalPrompt: false,
    });
    return (await execute()) === 'deferred' ? 'deferred' : 'executed';
  }
  if (!condition.enabled) {
    observePreconditionSafely(task, observer, {
      precondition: 'disabled',
      additionalPrompt: false,
    });
    return (await execute()) === 'deferred' ? 'deferred' : 'executed';
  }

  let result: Awaited<ReturnType<typeof runSchedulePrecondition>>;
  try {
    const workingDir = resolvePreconditionWorkingDir(task.workingDir);
    const script = condition.source.kind === 'inline'
      ? condition.source.script
      : dependencies.readFile(condition.source.path, workingDir);
    result = await dependencies.run(script, workingDir);
  } catch (error) {
    observePreconditionSafely(task, observer, {
      precondition: 'error',
      additionalPrompt: false,
    });
    throw error;
  }
  if (result.decision === 'skip') {
    observePreconditionSafely(task, observer, {
      precondition: 'skipped',
      additionalPrompt: false,
    });
    logger.info(
      `[scheduler] Task "${task.name}" (${task.id}) skipped: Bash precondition did not return 1`,
    );
    return 'skipped';
  }

  observePreconditionSafely(task, observer, {
    precondition: 'passed',
    additionalPrompt: result.additionalPrompt !== undefined,
  });
  const dispatched = result.additionalPrompt === undefined
    ? await execute()
    : await execute(result.additionalPrompt);
  return dispatched === 'deferred' ? 'deferred' : 'executed';
}
