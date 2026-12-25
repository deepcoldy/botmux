import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { historyReadFilterArgs, EXCLUDE_DASHBOARD_HISTORY_ENV } from '../core/history-read-options.js';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { PROTECTED_SESSION_TOOL_READ_ENV, type ProtectedSessionToolReadAuthority } from './protected-session-tool-read.js';
import { attachmentsRoot, ATTACHMENTS_ROOT_ENV, STRICT_ATTACHMENTS_ROOT_ENV } from '../core/attachment-path.js';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import {
  botmuxCliInvocation,
  buildRelayHostEnv,
} from '../adapters/backend/sandbox.js';
import {
  MAX_REMOTE_RUNNER_SESSION_TOOL_ATTACHMENT_BYTES,
  MAX_REMOTE_RUNNER_SESSION_TOOL_FILE_ATTACHMENT_BYTES,
  MAX_REMOTE_RUNNER_SESSION_TOOL_FILE_ATTACHMENTS_TOTAL_BYTES,
  MAX_REMOTE_RUNNER_SESSION_TOOL_TEXT_BYTES,
  type RemoteRunnerSessionToolAttachment,
  type RemoteRunnerSessionToolHostCapabilities,
  type RemoteRunnerSessionToolHostFileAttachment,
  type RemoteRunnerSessionToolInlineAttachment,
  type RemoteRunnerSessionToolRequest,
  type RemoteRunnerSessionToolResult,
} from '../adapters/backend/remote-runner-protocol.js';

const MAX_STDERR_BYTES = 64 * 1024;
const MAX_ATTACHMENTS = 8;
const DEFAULT_TIMEOUT_MS = 60_000;

export class QuotedAttachmentCountError extends Error {
  constructor(readonly actualCount: number, readonly limitCount: number) {
    super(`quoted returned more than ${limitCount} attachments: ${actualCount}`);
    this.name = 'QuotedAttachmentCountError';
  }
}

export class QuotedAttachmentLimitError extends Error {
  constructor(readonly actualBytes: number, readonly limitBytes: number) {
    super(`quoted attachments exceed the transfer limit: ${actualBytes} bytes > ${limitBytes} bytes`);
    this.name = 'QuotedAttachmentLimitError';
  }
}

export interface RemoteRunnerSessionToolHostContext {
  sessionId: string;
  turnId: string;
  chatId: string;
  controllerOpenId?: string;
  dispatchAttempt?: number;
  env?: NodeJS.ProcessEnv;
  cliPath?: string;
  timeoutMs?: number;
  /** Total quoted-attachment budget. Defaults to the remote-runner wire limit;
   *  the local sandbox relay (outbox) passes a larger one. */
  maxAttachmentBytes?: number;
  /** Defaults to `inline` (base64 inside the result line). */
  attachmentTransfer?: RemoteRunnerSessionToolHostCapabilities['attachmentTransfer'];
  /** Host-frozen substitute policy; never part of the model-visible request. */
  excludeDashboardHistory?: boolean;
  /** Per-session download root for substitute quoted attachments. */
  attachmentsRoot?: string;
  protectedRead?: ProtectedSessionToolReadAuthority;
}

function fileSha256(path: string, expected: { dev: number; ino: number }): string {
  const digest = createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.dev !== expected.dev || st.ino !== expected.ino) {
      throw new Error('quoted attachment changed while it was being read');
    }
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      digest.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return digest.digest('hex');
}

function boundedDiagnostic(value: string, fallback: string): string {
  const normalized = value.trim().replace(/\s+/g, ' ');
  return (normalized || fallback).slice(0, 1000);
}

export function remoteRunnerSessionToolArgs(
  request: RemoteRunnerSessionToolRequest,
  sessionId: string,
  chatId?: string,
): string[] {
  switch (request.tool) {
    case 'history':
      return [
        'history',
        ...(request.limit !== undefined ? ['--limit', String(request.limit)] : []),
        ...(request.scope ? ['--scope', request.scope] : []),
        ...(request.chatId ? [`--chat-id=${request.chatId}`] : []),
        ...historyReadFilterArgs(request),
        '--session-id', sessionId,
      ];
    case 'quoted':
      return [
        'quoted', request.messageId,
        '--remote-runner-session-tool',
        ...(request.raw ? ['--raw'] : []),
        ...(request.download === false ? ['--no-download'] : []),
        '--session-id', sessionId,
      ];
    case 'bots.list':
      return ['bots', 'list', '--scope', 'chat', '--session-id', sessionId];
    case 'skill.list':
      return ['skill', 'list'];
    case 'skill.show':
      return ['skill', 'show', request.name];
    case 'skill.read':
      return ['skill', 'read', request.name, request.path];
    case 'skill.resources':
      return ['skill', 'resources', request.name];
    case 'schedule.list':
      return [
        'schedule', 'list',
        ...(chatId ? ['--chat-id', chatId] : []),
        '--remote-runner-session-tool',
      ];
    case 'schedule.add': {
      const position = request.position ?? 'top-level';
      return [
        'schedule', 'add', `--schedule=${request.schedule}`,
        `--prompt=${request.prompt}`,
        ...(request.name ? [`--name=${request.name}`] : []),
        ...(request.chatId ? [`--chat-id=${request.chatId}`] : []),
        position === 'topic' ? '--topic' : position === 'new-topic' ? '--new-topic' : '--top-level',
        ...(request.bindSession ? ['--bind-session'] : []),
        ...(request.followActive ? ['--follow-active'] : []),
        ...(request.topicTitle ? [`--topic-title=${request.topicTitle}`] : []),
        ...(request.silent ? ['--silent'] : []),
        ...(request.model ? [`--model=${request.model}`] : []),
        ...(request.reasoningEffort ? [`--reasoning-effort=${request.reasoningEffort}`] : []),
        ...(request.calendar ? [`--calendar=${request.calendar}`] : []),
        ...(request.calendarDayType ? [`--calendar-day-type=${request.calendarDayType}`] : []),
        '--remote-runner-session-tool',
      ];
    }
    case 'schedule.update':
      return [
        'schedule', 'update', request.taskId,
        ...(request.schedule !== undefined ? [`--schedule=${request.schedule}`] : []),
        ...(request.prompt !== undefined ? [`--prompt=${request.prompt}`] : []),
        ...(request.name !== undefined ? [`--name=${request.name}`] : []),
        ...(request.chatId !== undefined ? [`--chat-id=${request.chatId}`] : []),
        ...(request.model !== undefined
          ? [`--model=${request.model === null ? 'none' : request.model}`]
          : []),
        ...(request.silent === true ? ['--silent'] : request.silent === false ? ['--no-silent'] : []),
        ...(request.calendar !== undefined
          ? [`--calendar=${request.calendar === null ? 'none' : request.calendar}`]
          : []),
        ...(request.calendarDayType ? [`--calendar-day-type=${request.calendarDayType}`] : []),
        '--remote-runner-session-tool',
      ];
    case 'schedule.remove':
    case 'schedule.pause':
    case 'schedule.resume':
    case 'schedule.run':
      return [
        'schedule', request.tool.slice('schedule.'.length), request.taskId,
        '--remote-runner-session-tool',
      ];
  }
}

export function quotedAttachments(
  stdout: string,
  env: NodeJS.ProcessEnv,
  maxAttachmentBytes?: number,
  transfer?: 'inline',
  softOverflow?: boolean,
): { stdout: string; attachments?: RemoteRunnerSessionToolInlineAttachment[] };
export function quotedAttachments(
  stdout: string,
  env: NodeJS.ProcessEnv,
  maxAttachmentBytes: number | undefined,
  transfer: 'host_file',
  softOverflow?: boolean,
): { stdout: string; attachments?: RemoteRunnerSessionToolHostFileAttachment[] };
export function quotedAttachments(
  stdout: string,
  env: NodeJS.ProcessEnv,
  maxAttachmentBytes?: number,
  transfer?: RemoteRunnerSessionToolHostCapabilities['attachmentTransfer'],
  softOverflow?: boolean,
): { stdout: string; attachments?: RemoteRunnerSessionToolAttachment[] };
export function quotedAttachments(
  stdout: string,
  env: NodeJS.ProcessEnv,
  maxAttachmentBytes?: number,
  transfer: RemoteRunnerSessionToolHostCapabilities['attachmentTransfer'] = 'inline',
  softOverflow = false,
): { stdout: string; attachments?: RemoteRunnerSessionToolAttachment[] } {
  const hostFile = transfer === 'host_file';
  const perAttachmentLimit = maxAttachmentBytes !== undefined
    ? maxAttachmentBytes
    : hostFile
      ? MAX_REMOTE_RUNNER_SESSION_TOOL_FILE_ATTACHMENT_BYTES
      : MAX_REMOTE_RUNNER_SESSION_TOOL_ATTACHMENT_BYTES;
  const totalLimit = maxAttachmentBytes !== undefined
    ? maxAttachmentBytes
    : hostFile
      ? MAX_REMOTE_RUNNER_SESSION_TOOL_FILE_ATTACHMENTS_TOTAL_BYTES
      : MAX_REMOTE_RUNNER_SESSION_TOOL_ATTACHMENT_BYTES;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { stdout };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { stdout };
  const root = parsed as Record<string, unknown>;
  // Single quoted keeps a top-level `attachments` array; batch quoted nests one
  // envelope per requested id under `messages`. Both shapes must cross the same
  // root-escape and budget validation, otherwise multi-id reads would hand the
  // remote side unreadable host paths without transferring any bytes.
  const holders: Array<Record<string, unknown>> = [];
  if (Array.isArray(root.attachments)) holders.push(root);
  if (Array.isArray(root.messages)) {
    for (const message of root.messages) {
      if (message && typeof message === 'object' && !Array.isArray(message)
          && Array.isArray((message as Record<string, unknown>).attachments)) {
        holders.push(message as Record<string, unknown>);
      }
    }
  }
  const totalCount = holders.reduce((count, holder) => count + (holder.attachments as unknown[]).length, 0);
  if (totalCount === 0) return { stdout };
  if (totalCount > MAX_ATTACHMENTS) {
    throw new QuotedAttachmentCountError(totalCount, MAX_ATTACHMENTS);
  }

  const dataDir = env.SESSION_DATA_DIR?.trim();
  if (!dataDir) throw new Error('SESSION_DATA_DIR is unavailable for quoted attachments');
  const attachmentRootInput = attachmentsRoot(env, dataDir);
  const attachmentRootInfo = lstatSync(attachmentRootInput);
  if (attachmentRootInfo.isSymbolicLink() || !attachmentRootInfo.isDirectory()) {
    throw new Error('BotMux attachment root is unsafe');
  }
  const attachmentRoot = realpathSync(attachmentRootInput);
  const attachmentPrefix = attachmentRoot.endsWith(sep) ? attachmentRoot : `${attachmentRoot}${sep}`;
  const transferred: RemoteRunnerSessionToolAttachment[] = [];
  let totalBytes = 0;
  let placeholderIndex = 0;

  const transferOne = (raw: unknown): void => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('quoted returned an invalid attachment');
    }
    const item = raw as Record<string, unknown>;
    const path = typeof item.path === 'string' ? item.path : '';
    const name = typeof item.name === 'string' ? basename(item.name).slice(0, 255) : '';
    const type = item.type;
    if (!path || !name || (type !== 'image' && type !== 'file' && type !== 'video')) {
      throw new Error('quoted returned an invalid attachment');
    }
    const info = lstatSync(path);
    const resolved = realpathSync(path);
    if (info.isSymbolicLink() || !info.isFile()
        || (resolved !== attachmentRoot && !resolved.startsWith(attachmentPrefix))) {
      throw new Error('quoted attachment escaped the BotMux attachment root');
    }
    if (info.size > perAttachmentLimit || totalBytes + info.size > totalLimit) {
      if (!softOverflow) {
        throw new QuotedAttachmentLimitError(totalBytes + info.size, totalLimit);
      }
      // Keep the quoted text and attachments that fit. Failing the whole call
      // would hide the message body too; mark only the oversized item.
      delete item.path;
      item.unavailable = 'exceeds_remote_transfer_limit';
      item.sizeBytes = info.size;
      item.transferLimitBytes = info.size > perAttachmentLimit ? perAttachmentLimit : totalLimit;
      return;
    }
    totalBytes += info.size;
    const placeholder = `botmux-session-tool://attachment/${placeholderIndex++}`;
    item.path = placeholder;
    const base = {
      placeholder,
      name,
      // Send video bytes as a file for existing runners; the quoted message keeps its video type.
      type: type === 'video' ? 'file' : type,
      ...(typeof item.mimeType === 'string' && item.mimeType.length <= 256
        ? { mimeType: item.mimeType }
        : {}),
    } as const;
    transferred.push(hostFile
      ? {
          ...base,
          hostFile: {
            path: relative(attachmentRoot, resolved).split(sep).join('/'),
            sizeBytes: info.size,
            sha256: fileSha256(resolved, info),
          },
        }
      : {
          ...base,
          dataBase64: readVerifiedFile(resolved, info).toString('base64'),
        });
  };

  for (const holder of holders) {
    for (const item of holder.attachments as unknown[]) transferOne(item);
  }

  return {
    stdout: `${JSON.stringify(root, null, 2)}\n`,
    ...(transferred.length > 0 ? { attachments: transferred } : {}),
  };
}

/** Execute one strictly structured BotMux session helper on the trusted host.
 * The provider cannot select a session, chat, bot, executable, arbitrary argv
 * or environment value. Schedule mutations still pass through the daemon's
 * current-turn authorization. */
export async function runRemoteRunnerSessionTool(
  request: RemoteRunnerSessionToolRequest,
  context: RemoteRunnerSessionToolHostContext,
): Promise<RemoteRunnerSessionToolResult> {
  const invocation = botmuxCliInvocation(context.cliPath);
  const args = [
    ...invocation.args,
    ...remoteRunnerSessionToolArgs(request, context.sessionId, context.chatId),
  ];
  const env = buildRelayHostEnv(context.env ?? process.env);
  env.BOTMUX_HOST_RELAY_AUTHORIZED = '1';
  env.BOTMUX_REMOTE_RUNNER_SESSION_TOOL = '1';
  env.BOTMUX_SESSION_ID = context.sessionId;
  env.BOTMUX_TURN_ID = context.turnId;
  env.BOTMUX_CHAT_ID = context.chatId;
  if (context.excludeDashboardHistory) env[EXCLUDE_DASHBOARD_HISTORY_ENV] = '1';
  else delete env[EXCLUDE_DASHBOARD_HISTORY_ENV];
  if (context.attachmentsRoot !== undefined) {
    if (!isAbsolute(context.attachmentsRoot) || resolve(context.attachmentsRoot) !== context.attachmentsRoot) {
      return { outcome: 'rejected', code: 'session_tool_attachment_root_invalid', message: 'The session attachment root is not an absolute normalized path.' };
    }
    env[ATTACHMENTS_ROOT_ENV] = context.attachmentsRoot;
    env[STRICT_ATTACHMENTS_ROOT_ENV] = '1';
  } else {
    delete env[STRICT_ATTACHMENTS_ROOT_ENV];
  }
  if (context.protectedRead) {
    env[PROTECTED_SESSION_TOOL_READ_ENV.enabled] = '1';
    env[PROTECTED_SESSION_TOOL_READ_ENV.callerOpenId] = context.protectedRead.callerOpenId;
    env[PROTECTED_SESSION_TOOL_READ_ENV.userUnionId] = context.protectedRead.userUnionId;
    env[PROTECTED_SESSION_TOOL_READ_ENV.credential] = context.protectedRead.credential;
    env[PROTECTED_SESSION_TOOL_READ_ENV.channelId] = context.protectedRead.channelId;
    env[PROTECTED_SESSION_TOOL_READ_ENV.capability] = context.protectedRead.capability;
  }
  if (context.controllerOpenId) {
    env.BOTMUX_REMOTE_RUNNER_CONTROLLER_OPEN_ID = context.controllerOpenId;
  } else {
    delete env.BOTMUX_REMOTE_RUNNER_CONTROLLER_OPEN_ID;
  }
  if (context.dispatchAttempt !== undefined) {
    env.BOTMUX_DISPATCH_ATTEMPT = String(context.dispatchAttempt);
  } else {
    delete env.BOTMUX_DISPATCH_ATTEMPT;
  }

  return new Promise<RemoteRunnerSessionToolResult>((resolve) => {
    const child = spawn(invocation.command, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let captureOverflow = false;
    let timedOut = false;
    let settled = false;
    const finish = (result: RemoteRunnerSessionToolResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const append = (current: string, chunk: Buffer | string, limit: number): string => {
      const next = current + String(chunk);
      if (Buffer.byteLength(next, 'utf8') > limit) {
        captureOverflow = true;
        child.kill('SIGTERM');
        return next.slice(-limit);
      }
      return next;
    };
    child.stdout.on('data', chunk => {
      stdout = append(stdout, chunk, MAX_REMOTE_RUNNER_SESSION_TOOL_TEXT_BYTES);
    });
    child.stderr.on('data', chunk => {
      stderr = append(stderr, chunk, MAX_STDERR_BYTES);
    });
    let forceKill: NodeJS.Timeout | undefined;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      forceKill = setTimeout(() => child.kill('SIGKILL'), 2_000);
      forceKill.unref?.();
    }, context.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    timeout.unref?.();
    child.on('error', error => {
      clearTimeout(timeout);
      if (forceKill) clearTimeout(forceKill);
      finish({
        outcome: 'unknown',
        code: 'session_tool_child_failed',
        message: boundedDiagnostic(error.message, 'The BotMux session tool child failed to start.'),
      });
    });
    child.on('close', code => {
      clearTimeout(timeout);
      if (forceKill) clearTimeout(forceKill);
      if (captureOverflow) {
        finish({
          outcome: 'rejected',
          code: 'session_tool_result_oversized',
          message: 'The BotMux session tool produced an oversized result.',
        });
        return;
      }
      if (timedOut) {
        finish({
          outcome: 'unknown',
          code: 'session_tool_timeout',
          message: 'The BotMux session tool timed out.',
        });
        return;
      }
      if (code === null) {
        finish({
          outcome: 'unknown',
          code: 'session_tool_exit_unknown',
          message: 'The BotMux session tool exited without a verifiable status.',
        });
        return;
      }
      try {
        const packaged = request.tool === 'quoted'
          ? quotedAttachments(
              stdout,
              env,
              context.maxAttachmentBytes,
              context.attachmentTransfer,
              context.maxAttachmentBytes === undefined,
            )
          : { stdout };
        finish({
          outcome: 'completed',
          exitCode: code,
          stdout: packaged.stdout,
          stderr,
          ...('attachments' in packaged && packaged.attachments
            ? { attachments: packaged.attachments }
            : {}),
        });
      } catch (error) {
        finish({
          outcome: 'rejected',
          code: 'session_tool_attachment_rejected',
          message: boundedDiagnostic(
            error instanceof Error ? error.message : String(error),
            'The quoted attachment transfer was rejected.',
          ),
        });
      }
    });
  });
}

/** Read the file that was validated, not whatever the path names now: open
 *  without following a symlink and require the same inode. */
export function readVerifiedFile(path: string, expected: { dev: number; ino: number }): Buffer {
  const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.dev !== expected.dev || st.ino !== expected.ino) {
      throw new Error('quoted attachment changed while it was being read');
    }
    return readFileSync(fd);
  } finally { closeSync(fd); }
}
