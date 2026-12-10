import { spawn } from 'node:child_process';
import { logger } from '../utils/logger.js';
import { expandHomePath } from '../utils/working-dir.js';

export const DEFAULT_PRECHECK_TIMEOUT_MS = 3_000;
export const MAX_PRECHECK_TIMEOUT_MS = 5_000;
export const DEFAULT_PRECHECK_RELEASE_TIMEOUT_MS = 1_500;
const SIGKILL_GRACE_MS = 200;
const CLEANUP_POLL_MS = 20;
/** Collect the parent's final stdio chunks briefly after `exit`, even when a
 * descendant inherits the pipes and prevents `close` from ever firing. */
const EXIT_STDIO_DRAIN_MS = 100;
const MAX_STDOUT_BYTES = 128 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;

/**
 * Trusted local-only precheck hook configuration for a message listener.
 * Must only be loaded from local `bots.json`, never mutated via Dashboard APIs.
 */
export interface MessageListenerPrecheckConfig {
  enabled?: boolean;
  /** Command argv executed directly without a shell (`shell: false`). */
  command: string[];
  /**
   * Optional trusted local working directory for executing `command` and
   * `releaseCommand`. Local `bots.json` only (never mutable via Dashboard);
   * when omitted, falls back to the bot's local `defaultWorkingDir` or `process.cwd()`,
   * never to the Dashboard-editable listener `workingDir`.
   */
  cwd?: string;
  /**
   * Optional idempotent rollback command invoked best-effort (1500ms cap) when:
   * - `reply_and_skip` reply delivery is rejected (`release_reason: "reply_error"`)
   *   or ends with unknown delivery state (`"reply_uncertain"`),
   * - `allow` is not durably admitted downstream (`"not_admitted"` / `"handle_new_topic_failed"`),
   * - precheck exits ambiguously after possibly mutating state (`"precheck_uncertain"`).
   *
   * Stdin contract: single-line UTF-8 JSON (`PrecheckReleasePayload`) + `\n`.
   * Exit contract: exit code `0` signals released / idempotent no-op; non-zero
   * exit or timeout is logged and never blocks inbound dispatch.
   */
  releaseCommand?: string[];
  timeoutMs?: number;
  shadowOnly?: boolean;
}

/** Single-line UTF-8 JSON written to `precheck.command` stdin. */
export interface PrecheckInputPayload {
  lark_app_id: string;
  chat_id: string;
  /** Session anchor ID matching the `BOTMUX_ROOT_MESSAGE_ID` handleNewTopic will store. */
  root_message_id: string;
  /** Original Lark thread root ID (`message.root_id` when in an existing thread, else `message_id`). */
  thread_root_id: string;
  message_id: string;
  listener_name: string;
  title: string;
  card_text: string;
  shadow_only: boolean;
}

export type PrecheckReleaseReason =
  | 'reply_error'
  | 'reply_uncertain'
  | 'not_admitted'
  | 'handle_new_topic_failed'
  | 'precheck_uncertain';

/** Single-line UTF-8 JSON written to `precheck.releaseCommand` stdin. */
export interface PrecheckReleasePayload {
  lark_app_id: string;
  chat_id: string;
  root_message_id: string;
  thread_root_id: string;
  message_id: string;
  listener_name: string;
  release_reason: PrecheckReleaseReason;
}

export type PrecheckAction = 'reply_and_skip' | 'allow';

export interface PrecheckResult {
  action: PrecheckAction;
  failOpen: boolean;
  failOpenReason?: string;
  /**
   * True when the precheck process actually started and failed ambiguously
   * (timeout, non-zero exit, output overflow, invalid protocol output), so
   * callers can run an idempotent `releaseCommand` before falling through.
   */
  maybeMutated?: boolean;
  latencyMs: number;
  kind?: string;
  reply_text?: string;
  skip_reply?: boolean;
  reason?: string;
}

export function normalizePrecheckTimeoutMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_PRECHECK_TIMEOUT_MS;
  }
  return Math.min(MAX_PRECHECK_TIMEOUT_MS, Math.max(1, Math.floor(raw)));
}

function normalizeCommandVector(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  if (!raw.every((item): item is string => typeof item === 'string')) return undefined;
  const executable = raw[0].trim();
  if (!executable) return undefined;
  return [executable, ...raw.slice(1)];
}

/** Expand a leading `~/` in the executable only at spawn time, so normal
 * config-preservation writes never rewrite the operator's original argv. */
function commandForExecution(raw: unknown): string[] | undefined {
  const command = normalizeCommandVector(raw);
  if (!command) return undefined;
  command[0] = expandHomePath(command[0]);
  return command;
}

export function normalizeMessageListenerPrecheck(raw: unknown): MessageListenerPrecheckConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entry = raw as Record<string, unknown>;
  const command = normalizeCommandVector(entry.command);
  if (!command) return undefined;
  const releaseCommand = normalizeCommandVector(entry.releaseCommand);
  const cwd = typeof entry.cwd === 'string' && entry.cwd.trim() ? entry.cwd.trim() : undefined;
  return {
    enabled: entry.enabled === true,
    command,
    ...(cwd ? { cwd } : {}),
    ...(releaseCommand ? { releaseCommand } : {}),
    ...(entry.timeoutMs !== undefined ? { timeoutMs: normalizePrecheckTimeoutMs(entry.timeoutMs) } : {}),
    ...(entry.shadowOnly === true ? { shadowOnly: true } : {}),
  };
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform !== 'win32') process.kill(-pid, signal);
    else process.kill(pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Process or group already exited.
    }
  }
}

function isProcessGroupAlive(pid: number | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    if (process.platform !== 'win32') process.kill(-pid, 0);
    else process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface SpawnExecResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  spawnError?: string;
  latencyMs: number;
}

function spawnJsonCommand(
  command: string[],
  stdinJson: string,
  timeoutMs: number,
  cwd?: string,
): Promise<SpawnExecResult> {
  const startedAt = Date.now();
  return new Promise<SpawnExecResult>((resolve) => {
    const [cmd, ...args] = command;
    let settled = false;
    let terminating = false;
    let timedOut = false;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let child: ReturnType<typeof spawn> | undefined;

    const clearTimers = () => {
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = undefined; }
      if (drainTimer) { clearTimeout(drainTimer); drainTimer = undefined; }
      if (killTimer) { clearTimeout(killTimer); killTimer = undefined; }
      if (pollTimer) { clearInterval(pollTimer); pollTimer = undefined; }
    };

    const disposeStreams = () => {
      if (!child) return;
      for (const stream of [child.stdin, child.stdout, child.stderr]) {
        if (!stream) continue;
        stream.removeAllListeners('data');
        stream.removeAllListeners('end');
        stream.removeAllListeners('close');
        if (!stream.destroyed) stream.destroy();
      }
      child.removeAllListeners('close');
      child.removeAllListeners('exit');
      child.removeAllListeners('error');
    };

    const finish = (partial: Omit<SpawnExecResult, 'latencyMs'>) => {
      if (settled) return;
      settled = true;
      clearTimers();
      disposeStreams();
      resolve({ ...partial, latencyMs: Date.now() - startedAt });
    };

    /**
     * Unified process-group teardown shared by normal exit (catches surviving
     * background grandchildren), output overflow, and hard timeout.
     */
    const ensureGroupStoppedAndFinish = (partial: Omit<SpawnExecResult, 'latencyMs'>) => {
      if (settled || terminating) return;
      terminating = true;
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = undefined; }
      disposeStreams();
      const pid = child?.pid;
      if (!isProcessGroupAlive(pid)) {
        finish(partial);
        return;
      }
      killProcessGroup(pid, 'SIGTERM');
      pollTimer = setInterval(() => {
        if (!isProcessGroupAlive(pid)) {
          finish(partial);
        }
      }, CLEANUP_POLL_MS);
      killTimer = setTimeout(() => {
        if (isProcessGroupAlive(pid)) {
          killProcessGroup(pid, 'SIGKILL');
        }
        finish(partial);
      }, SIGKILL_GRACE_MS);
    };

    try {
      child = spawn(cmd, args, {
        shell: false,
        detached: process.platform !== 'win32',
        ...(cwd ? { cwd } : {}),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish({
        exitCode: null,
        signal: null,
        stdout: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        spawnError: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (terminating || settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stdoutBytes + buf.length > MAX_STDOUT_BYTES) {
        stdoutTruncated = true;
        ensureGroupStoppedAndFinish({
          exitCode: null,
          signal: 'SIGTERM',
          stdout: '',
          stdoutTruncated: true,
          stderrTruncated,
          timedOut: false,
        });
        return;
      }
      stdoutBytes += buf.length;
      stdoutChunks.push(buf);
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (terminating || settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stderrBytes + buf.length > MAX_STDERR_BYTES) {
        stderrTruncated = true;
        ensureGroupStoppedAndFinish({
          exitCode: null,
          signal: 'SIGTERM',
          stdout: '',
          stdoutTruncated,
          stderrTruncated: true,
          timedOut: false,
        });
        return;
      }
      stderrBytes += buf.length;
    });

    child.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException)?.code;
      ensureGroupStoppedAndFinish({
        exitCode: null,
        signal: null,
        stdout: '',
        stdoutTruncated,
        stderrTruncated,
        timedOut,
        spawnError: code || err.message || String(err),
      });
    });

    child.on('exit', (code, signal) => {
      if (settled || terminating) return;
      // The parent's own execution is over; do not let a descendant holding
      // stdout/stderr turn this into a hook timeout. Give final pipe chunks a
      // short drain window, then tear down the whole process group.
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = undefined; }
      drainTimer = setTimeout(() => {
        ensureGroupStoppedAndFinish({
          exitCode: code,
          signal,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stdoutTruncated,
          stderrTruncated,
          timedOut: false,
        });
      }, EXIT_STDIO_DRAIN_MS);
    });

    child.on('close', (code, signal) => {
      ensureGroupStoppedAndFinish({
        exitCode: code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stdoutTruncated,
        stderrTruncated,
        timedOut,
      });
    });

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      ensureGroupStoppedAndFinish({
        exitCode: null,
        signal: 'SIGKILL',
        stdout: '',
        stdoutTruncated,
        stderrTruncated,
        timedOut: true,
      });
    }, timeoutMs);

    if (child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE when child exits before consuming stdin.
      });
      child.stdin.end(`${stdinJson}\n`);
    }
  });
}

function failOpenResult(reason: string, latencyMs: number, maybeMutated: boolean): PrecheckResult {
  return {
    action: 'allow',
    failOpen: true,
    failOpenReason: reason,
    maybeMutated,
    latencyMs,
  };
}

function parsePrecheckStdout(rawStdout: string, latencyMs: number): PrecheckResult {
  const trimmed = rawStdout.trim();
  if (!trimmed) return failOpenResult('empty_stdout', latencyMs, true);

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return failOpenResult('invalid_json', latencyMs, true);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return failOpenResult('invalid_json_object', latencyMs, true);
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.action !== 'reply_and_skip' && obj.action !== 'allow') {
    return failOpenResult('invalid_action', latencyMs, true);
  }

  if (obj.skip_reply !== undefined && obj.skip_reply !== null && typeof obj.skip_reply !== 'boolean') {
    return failOpenResult('invalid_skip_reply', latencyMs, true);
  }

  const skipReply = obj.skip_reply === true;
  const replyText = typeof obj.reply_text === 'string' ? obj.reply_text : undefined;
  if (obj.action === 'reply_and_skip' && !skipReply) {
    if (!replyText || !replyText.trim()) {
      return failOpenResult('empty_reply_text', latencyMs, true);
    }
  }

  return {
    action: obj.action,
    failOpen: false,
    latencyMs,
    ...(typeof obj.kind === 'string' ? { kind: obj.kind } : {}),
    ...(replyText !== undefined ? { reply_text: replyText } : {}),
    ...(skipReply ? { skip_reply: true } : {}),
    ...(typeof obj.reason === 'string' ? { reason: obj.reason } : {}),
  };
}

export async function runPrecheck(
  config: MessageListenerPrecheckConfig,
  payload: PrecheckInputPayload,
  options?: { cwd?: string },
): Promise<PrecheckResult> {
  const command = commandForExecution(config.command);
  if (!command) return failOpenResult('invalid_command', 0, false);

  const timeoutMs = normalizePrecheckTimeoutMs(config.timeoutMs);
  const exec = await spawnJsonCommand(command, JSON.stringify(payload), timeoutMs, options?.cwd);
  if (exec.timedOut) return failOpenResult('timeout', exec.latencyMs, true);
  if (exec.spawnError) return failOpenResult(`spawn_error:${exec.spawnError}`, exec.latencyMs, false);
  if (exec.stdoutTruncated) return failOpenResult('stdout_too_large', exec.latencyMs, true);
  if (exec.stderrTruncated) return failOpenResult('stderr_too_large', exec.latencyMs, true);
  if (exec.exitCode !== 0) {
    const codeLabel = exec.exitCode !== null ? `exit_${exec.exitCode}` : `signal_${exec.signal ?? 'unknown'}`;
    return failOpenResult(codeLabel, exec.latencyMs, true);
  }
  return parsePrecheckStdout(exec.stdout, exec.latencyMs);
}

export async function runPrecheckRelease(
  config: MessageListenerPrecheckConfig,
  payload: PrecheckReleasePayload,
  options?: { cwd?: string; timeoutMs?: number },
): Promise<boolean> {
  const releaseCommand = commandForExecution(config.releaseCommand);
  if (!releaseCommand) return false;
  const timeoutMs = typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Math.min(MAX_PRECHECK_TIMEOUT_MS, Math.max(1, Math.floor(options.timeoutMs)))
    : DEFAULT_PRECHECK_RELEASE_TIMEOUT_MS;
  try {
    const exec = await spawnJsonCommand(releaseCommand, JSON.stringify(payload), timeoutMs, options?.cwd);
    if (exec.timedOut || exec.spawnError || exec.stdoutTruncated || exec.stderrTruncated || exec.exitCode !== 0) {
      logger.warn(
        `[listener-precheck:${payload.lark_app_id}] release failed ` +
        `reason=${payload.release_reason} timed_out=${exec.timedOut} exit=${exec.exitCode ?? '-'} error=${exec.spawnError ?? '-'}`,
      );
      return false;
    }
    return true;
  } catch (err) {
    logger.warn(
      `[listener-precheck:${payload.lark_app_id}] release threw reason=${payload.release_reason}: ` +
      `${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}
