import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  botmuxCliInvocation,
  buildRelayHostEnv,
} from '../adapters/backend/sandbox.js';
import { parseScheduledTurnId } from '../core/scheduled-turn-provenance.js';
import {
  remoteRunnerOutboundHostFilePathParts,
  type RemoteRunnerOutboundHostFile,
  type RemoteRunnerOutboundMessage,
  type RemoteRunnerOutboundMessageResult,
  type RemoteRunnerScheduleSelfCleanup,
} from '../adapters/backend/remote-runner-protocol.js';

const MAX_CAPTURE_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
/** Uploads of host files take longer than a text card; allow one extra second
 * per MiB, up to five minutes. */
const HOST_FILE_TIMEOUT_MS_PER_MIB = 1_000;
const MAX_HOST_FILE_TIMEOUT_MS = 300_000;
const HOST_FILE_COPY_CHUNK_BYTES = 1024 * 1024;

/** Directory below `SESSION_DATA_DIR` where the provider stages outbound files. */
export const REMOTE_RUNNER_OUTBOUND_HOST_FILE_DIR = 'remote-outbound';

export class RemoteRunnerOutboundHostFileError extends Error {
  constructor(readonly code: 'outbound_host_file_rejected' | 'outbound_host_file_mismatch') {
    super(code);
  }
}

/** Copy one provider-owned Host file into `target`, re-checking what the
 * provider described. Every path segment must be a real directory (no symlink),
 * the leaf is opened with O_NOFOLLOW and must be a regular file whose size and
 * SHA-256 match. Only the copy is handed to `botmux send`, so the provider can
 * clean up its own file independently. */
export function copyRemoteRunnerOutboundHostFile(
  root: string,
  hostFile: RemoteRunnerOutboundHostFile,
  target: string,
): void {
  const parts = remoteRunnerOutboundHostFilePathParts(hostFile.path);
  if (!parts) throw new RemoteRunnerOutboundHostFileError('outbound_host_file_rejected');
  let current = root;
  try {
    for (const part of [undefined, ...parts.slice(0, -1)]) {
      if (part !== undefined) current = join(current, part);
      const info = lstatSync(current);
      if (!info.isDirectory() || info.isSymbolicLink()) {
        throw new RemoteRunnerOutboundHostFileError('outbound_host_file_rejected');
      }
    }
  } catch (error) {
    if (error instanceof RemoteRunnerOutboundHostFileError) throw error;
    throw new RemoteRunnerOutboundHostFileError('outbound_host_file_rejected');
  }
  let source: number;
  try {
    source = openSync(
      join(current, parts[parts.length - 1]!),
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
    );
  } catch {
    throw new RemoteRunnerOutboundHostFileError('outbound_host_file_rejected');
  }
  let output: number | undefined;
  try {
    const info = fstatSync(source);
    if (!info.isFile()) throw new RemoteRunnerOutboundHostFileError('outbound_host_file_rejected');
    if (info.size !== hostFile.sizeBytes) {
      throw new RemoteRunnerOutboundHostFileError('outbound_host_file_mismatch');
    }
    output = openSync(target, 'wx', 0o600);
    const digest = createHash('sha256');
    const buffer = Buffer.allocUnsafe(HOST_FILE_COPY_CHUNK_BYTES);
    let copied = 0;
    for (;;) {
      const read = readSync(source, buffer, 0, buffer.length, null);
      if (read === 0) break;
      copied += read;
      if (copied > hostFile.sizeBytes) break;
      const chunk = buffer.subarray(0, read);
      digest.update(chunk);
      let written = 0;
      while (written < read) written += writeSync(output, chunk, written, read - written);
    }
    if (copied !== hostFile.sizeBytes || digest.digest('hex') !== hostFile.sha256) {
      throw new RemoteRunnerOutboundHostFileError('outbound_host_file_mismatch');
    }
  } finally {
    closeSync(source);
    if (output !== undefined) closeSync(output);
  }
}

function hostFileTimeoutMs(message: RemoteRunnerOutboundMessage): number | undefined {
  const bytes = [
    ...(message.images ?? []).flatMap(image => ('hostFile' in image ? [image.hostFile.sizeBytes] : [])),
    ...(message.files ?? []).map(file => file.hostFile.sizeBytes),
  ].reduce((total, size) => total + size, 0);
  if (bytes === 0) return undefined;
  return Math.min(
    MAX_HOST_FILE_TIMEOUT_MS,
    DEFAULT_TIMEOUT_MS + Math.ceil(bytes / (1024 * 1024)) * HOST_FILE_TIMEOUT_MS_PER_MIB,
  );
}

export interface RemoteRunnerOutboundHostContext {
  sessionId: string;
  turnId: string;
  dispatchAttempt?: number;
  linkRefMode?: 'observe' | 'enabled';
  env?: NodeJS.ProcessEnv;
  cliPath?: string;
  timeoutMs?: number;
}

function boundedDiagnostic(value: string, fallback: string): string {
  const normalized = value.trim().replace(/\s+/g, ' ');
  return (normalized || fallback).slice(0, 1000);
}

export function classifyRemoteRunnerOutboundHostResult(
  exitCode: number | null,
  stdout: string,
  stderr: string,
  expectedScheduleTaskId?: string,
): RemoteRunnerOutboundMessageResult {
  if (exitCode === 0) {
    for (const line of stdout.trim().split('\n').reverse()) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as {
          success?: unknown;
          messageId?: unknown;
          scheduleSelfCleanup?: unknown;
        };
        if (parsed.success === true && typeof parsed.messageId === 'string' && parsed.messageId) {
          const rawCleanup = parsed.scheduleSelfCleanup;
          const cleanup = rawCleanup && typeof rawCleanup === 'object' && !Array.isArray(rawCleanup)
            ? rawCleanup as Record<string, unknown>
            : undefined;
          const normalizedCleanup = cleanup
            && cleanup.requested === true
            && typeof cleanup.taskId === 'string'
            && /^[0-9a-z_]{1,50}$/.test(cleanup.taskId)
            && (
              expectedScheduleTaskId === undefined
              || cleanup.taskId === expectedScheduleTaskId
            )
            && typeof cleanup.removed === 'boolean'
            && (cleanup.replay === undefined || typeof cleanup.replay === 'boolean')
            && (cleanup.error === undefined || typeof cleanup.error === 'string')
            ? {
                requested: true as const,
                taskId: cleanup.taskId,
                removed: cleanup.removed,
                ...(cleanup.replay === true ? { replay: true } : {}),
                ...(typeof cleanup.error === 'string' ? { error: cleanup.error } : {}),
              } satisfies RemoteRunnerScheduleSelfCleanup
            : undefined;
          const effectiveCleanup = normalizedCleanup ?? (expectedScheduleTaskId
            ? {
                requested: true as const,
                taskId: expectedScheduleTaskId,
                removed: false,
                error: 'scheduled self-cleanup result was missing or invalid',
              }
            : undefined);
          return {
            outcome: 'delivered',
            messageId: parsed.messageId,
            ...(effectiveCleanup ? { scheduleSelfCleanup: effectiveCleanup } : {}),
          };
        }
      } catch { /* keep looking for the CLI's final JSON line */ }
    }
    return {
      outcome: 'unknown',
      code: 'outbound_result_invalid',
      message: 'The BotMux send child exited successfully without a verifiable message id.',
    };
  }
  if (exitCode === 2) {
    const stableLinkRefCode = stderr.match(
      /botmux send refused: (link_ref_[a-z0-9_]+|expected_link_invalid_after_link_ref)\b/,
    )?.[1];
    if (stableLinkRefCode) {
      return {
        outcome: 'rejected',
        code: stableLinkRefCode,
        message: stableLinkRefCode,
      };
    }
    return {
      outcome: 'rejected',
      code: 'outbound_rejected',
      message: boundedDiagnostic(stderr, 'The outbound message was rejected before delivery.'),
    };
  }
  return {
    outcome: 'unknown',
    code: 'outbound_delivery_unknown',
    message: boundedDiagnostic(stderr, 'The outbound delivery result is unknown; do not retry automatically.'),
  };
}

/** Re-enter this exact BotMux build on the host so Remote Runner output uses
 * the ordinary send policy, routing, card renderer, hooks and Lark client.
 * The provider contributes only bounded content/addressing intent; session and
 * turn authority are frozen by the worker-owned environment below. */
export async function sendRemoteRunnerOutboundMessage(
  message: RemoteRunnerOutboundMessage,
  context: RemoteRunnerOutboundHostContext,
): Promise<RemoteRunnerOutboundMessageResult> {
  const expectedScheduleTaskId = message.scheduleRemoveSelf
    ? parseScheduledTurnId(context.turnId) ?? undefined
    : undefined;
  if (message.scheduleRemoveSelf && !expectedScheduleTaskId) {
    return {
      outcome: 'rejected',
      code: 'outbound_schedule_task_missing',
      message: 'Scheduled self-cleanup requires trusted scheduled-turn provenance.',
    };
  }
  const directory = mkdtempSync(join(tmpdir(), 'botmux-remote-outbound-'));
  const hostFileRoot = join(
    (context.env ?? process.env).SESSION_DATA_DIR ?? '',
    REMOTE_RUNNER_OUTBOUND_HOST_FILE_DIR,
  );
  let imagePaths: string[];
  let filePaths: string[];
  const contentPath = join(directory, 'content.md');
  try {
    writeFileSync(contentPath, message.content, { mode: 0o600 });
    imagePaths = (message.images ?? []).map((image, index) => {
      const path = join(directory, `image-${index}-${image.name}`);
      if ('hostFile' in image) {
        if (!(context.env ?? process.env).SESSION_DATA_DIR) {
          throw new RemoteRunnerOutboundHostFileError('outbound_host_file_rejected');
        }
        copyRemoteRunnerOutboundHostFile(hostFileRoot, image.hostFile, path);
      } else {
        writeFileSync(path, Buffer.from(image.dataBase64, 'base64'), { mode: 0o600 });
      }
      return path;
    });
    // Each file keeps its own directory so chat platforms display the original name.
    filePaths = (message.files ?? []).map((file, index) => {
      if (!(context.env ?? process.env).SESSION_DATA_DIR) {
        throw new RemoteRunnerOutboundHostFileError('outbound_host_file_rejected');
      }
      const fileDirectory = join(directory, `file-${index}`);
      mkdirSync(fileDirectory, { mode: 0o700 });
      const path = join(fileDirectory, file.name);
      copyRemoteRunnerOutboundHostFile(hostFileRoot, file.hostFile, path);
      return path;
    });
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    if (error instanceof RemoteRunnerOutboundHostFileError) {
      return {
        outcome: 'rejected',
        code: error.code,
        message: error.code === 'outbound_host_file_mismatch'
          ? 'An outbound file changed before the host could send it.'
          : 'An outbound file was not found where the provider described it.',
      };
    }
    throw error;
  }
  const invocation = botmuxCliInvocation(context.cliPath);
  const mentionArgs = message.mention === 'requester'
    ? ['--mention-back']
    : message.mention === 'explicit'
      ? (message.mentions ?? []).flatMap(target => ['--mention', target])
      : ['--no-mention'];
  const args = [
    ...invocation.args,
    'send',
    '--remote-runner-outbound',
    '--response-kind', message.responseKind,
    ...(message.scheduleRemoveSelf ? ['--schedule-remove-self'] : []),
    ...mentionArgs,
    '--content-file', contentPath,
    ...imagePaths.flatMap(path => ['--images', path]),
    ...filePaths.flatMap(path => ['--files', path]),
    '--session-id', context.sessionId,
  ];
  const env = buildRelayHostEnv(context.env ?? process.env);
  env.BOTMUX_HOST_RELAY_AUTHORIZED = '1';
  env.BOTMUX_SESSION_ID = context.sessionId;
  env.BOTMUX_TURN_ID = context.turnId;
  if (context.linkRefMode) env.BOTMUX_LINK_REF_TURN_MODE = context.linkRefMode;
  else delete env.BOTMUX_LINK_REF_TURN_MODE;
  if (context.dispatchAttempt !== undefined) {
    env.BOTMUX_DISPATCH_ATTEMPT = String(context.dispatchAttempt);
  } else {
    delete env.BOTMUX_DISPATCH_ATTEMPT;
  }

  try {
    return await new Promise<RemoteRunnerOutboundMessageResult>((resolve) => {
      const child = spawn(invocation.command, args, {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let captureOverflow = false;
      const append = (current: string, chunk: Buffer | string): string => {
        const next = current + String(chunk);
        if (Buffer.byteLength(next, 'utf8') > MAX_CAPTURE_BYTES) {
          captureOverflow = true;
          child.kill('SIGTERM');
          return next.slice(-MAX_CAPTURE_BYTES);
        }
        return next;
      };
      child.stdout.on('data', chunk => { stdout = append(stdout, chunk); });
      child.stderr.on('data', chunk => { stderr = append(stderr, chunk); });
      const timeout = setTimeout(
        () => child.kill('SIGTERM'),
        context.timeoutMs ?? hostFileTimeoutMs(message) ?? DEFAULT_TIMEOUT_MS,
      );
      timeout.unref?.();
      child.on('error', error => {
        clearTimeout(timeout);
        resolve({
          outcome: 'unknown',
          code: 'outbound_child_failed',
          message: boundedDiagnostic(error.message, 'The BotMux send child failed to start.'),
        });
      });
      child.on('close', code => {
        clearTimeout(timeout);
        if (captureOverflow) {
          resolve({
            outcome: 'unknown',
            code: 'outbound_result_oversized',
            message: 'The BotMux send child produced an oversized result; do not retry automatically.',
          });
          return;
        }
        resolve(classifyRemoteRunnerOutboundHostResult(
          code,
          stdout,
          stderr,
          expectedScheduleTaskId,
        ));
      });
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
