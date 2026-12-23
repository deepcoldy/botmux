/** Engine-neutral process primitives for short-lived workflow workers. */

import { fork, type ChildProcess, type ForkOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { WorkerToDaemon } from '../../types.js';

type WindowsForkOptions = ForkOptions & { windowsHide?: boolean };

export interface WorkerHandle {
  /** The optional callback receives IPC write failures (e.g. EPIPE /
   * ERR_IPC_CHANNEL_CLOSED) instead of letting them escape as an uncaught
   * error or unhandled rejection. */
  send(msg: unknown, callback?: (error?: Error | null) => void): void;
  on(event: 'message', cb: (msg: WorkerToDaemon) => void): void;
  on(event: 'exit', cb: (code: number | null) => void): void;
  /** ChildProcess `close` is the outer-process resource fence. Unlike `exit`,
   * it is also emitted after a spawn `error` once stdio/IPC are closed. */
  on(event: 'close', cb: (code: number | null) => void): void;
  on(event: 'error', cb: (err: Error) => void): void;
  kill(signal?: NodeJS.Signals): void;
  readonly pid?: number;
  readonly stdout?: NodeJS.ReadableStream | null;
  readonly stderr?: NodeJS.ReadableStream | null;
  /** Whether the IPC channel is still open. Best effort: the child can exit
   * between this read and `send`, so callers still need try/catch + callback. */
  readonly connected?: boolean;
}

/**
 * Best-effort IPC send for teardown/race control messages (`close`, contract
 * replies). A worker can exit while an abort or a binding reply is in flight;
 * the write then fails synchronously, via the send callback, or as an internal
 * rejected promise when no callback is supplied. The outer worker `close` event
 * remains the settlement fence, so a broken-channel failure here is benign and
 * must never throw into an abort/message listener or crash the process.
 */
export function sendWorkerControlMessage(worker: WorkerHandle, message: unknown): void {
  if (worker.connected === false) return;
  try {
    worker.send(message, () => { /* worker exited before the message flushed; close settles the attempt */ });
  } catch {
    /* channel closed between the connected check and the write */
  }
}

export interface WorkerProcessFactory {
  spawn(opts: WorkerSpawnOptions): WorkerHandle;
}

export type WorkerSpawnOptions = {
  workerPath: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
};

/** Default factory: real `node:child_process.fork` against `worker.js`. */
export const forkWorkerJsFactory: WorkerProcessFactory = {
  spawn(opts) {
    const child: ChildProcess = fork(opts.workerPath, [], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      cwd: opts.cwd,
      env: opts.env,
    } as WindowsForkOptions);
    return {
      send: (message, callback) => child.send(message as never, callback as never),
      on: (event: string, cb: (...args: unknown[]) => void) => {
        child.on(event as never, cb);
      },
      kill: (signal) => {
        // `child.killed` flips to true when kill(2) is *sent*, not when the
        // process exits. Using it as a guard suppresses TERM/KILL escalation
        // after an ignored SIGINT. Only an observed exit is terminal.
        if (child.exitCode === null && child.signalCode === null) child.kill(signal);
      },
      get pid() {
        return child.pid;
      },
      get stdout() {
        return child.stdout;
      },
      get stderr() {
        return child.stderr;
      },
      get connected() {
        return child.connected;
      },
    } as WorkerHandle;
  },
};

export function expandWorkflowWorkingDir(workingDir: string | undefined): string | undefined {
  if (!workingDir) return undefined;
  if (workingDir === '~') return homedir();
  if (workingDir.startsWith('~/')) return join(homedir(), workingDir.slice(2));
  return workingDir;
}

/** Deterministically map any string id to a UUID-v4-shaped hex token. */
export function syntheticSessionUuid(rawId: string): string {
  const hash = createHash('sha256').update(rawId).digest('hex');
  const version = `4${hash.slice(13, 16)}`;
  const variantNibble = ((parseInt(hash[16]!, 16) & 0x3) | 0x8).toString(16);
  const variant = `${variantNibble}${hash.slice(17, 20)}`;
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${version}-${variant}-${hash.slice(20, 32)}`;
}
