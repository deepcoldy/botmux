import { basename, isAbsolute, join, resolve } from 'node:path';
import { assertSafeAppId } from '../adapters/cli/read-isolation.js';
import { config } from '../config.js';

/** Overrides the attachment root for one host process. The sandbox relay sets
 *  it when it runs `quoted` for a sandbox: downloads then land in a directory
 *  the sandbox cannot reach (the shared bucket is sandbox-writable), and only
 *  the bytes are handed back. */
export const ATTACHMENTS_ROOT_ENV = 'BOTMUX_ATTACHMENTS_ROOT';
/** Trusted host switch requiring a symlink-free root below SESSION_DATA_DIR. */
export const STRICT_ATTACHMENTS_ROOT_ENV = 'BOTMUX_STRICT_ATTACHMENTS_ROOT';

export function attachmentsRoot(env: NodeJS.ProcessEnv = process.env, dataDir = config.session.dataDir): string {
  const override = env[ATTACHMENTS_ROOT_ENV]?.trim();
  return override && isAbsolute(override) ? resolve(override) : join(resolve(dataDir), 'attachments');
}

/**
 * Host-written downloads live outside the CLI-writable `attachments` tree. The
 * sandbox exposes this root read-only, so a CLI cannot swap a message directory
 * between the host's validation and open/rename. The existing relay override
 * deliberately covers both roots: relayed `quoted` already uses a host-private
 * sibling of the outbox and must keep its containment checks on that same root.
 */
export function hostAttachmentsRoot(env: NodeJS.ProcessEnv = process.env, dataDir = config.session.dataDir): string {
  const override = env[ATTACHMENTS_ROOT_ENV]?.trim();
  return override && isAbsolute(override) ? resolve(override) : join(resolve(dataDir), 'host-attachments');
}

/** A Lark-supplied file name as one path segment inside the message directory:
 *  never a traversal (`../x`, `..`), never empty. */
export function safeAttachmentFileName(name: string | undefined, fallback: string): string {
  const base = basename((name ?? '').replace(/\0/g, '').replace(/\\/g, '/'));
  return base === '' || base === '.' || base === '..' ? fallback : base;
}

function assertSafeMessageId(messageId: string): string {
  if (
    typeof messageId !== 'string'
    || messageId.length === 0
    || messageId === '..'
    || messageId.includes('/')
    || messageId.includes('\\')
    || messageId.includes('\0')
  ) {
    throw new Error('attachments: invalid messageId');
  }
  return messageId;
}

/** Per-bot bucket for host-written downloads; the sandbox gets it read-only. */
export function getHostAttachmentsDir(larkAppId: string, messageId: string, assistantOwnerOpenId?: string): string {
  const bucket = join(hostAttachmentsRoot(), assertSafeAppId(larkAppId));
  const safeMessageId = assertSafeMessageId(messageId);
  if (assistantOwnerOpenId !== undefined) {
    if (!/^ou_[a-f0-9]{32}$/.test(assistantOwnerOpenId)) throw new Error('attachments: invalid assistant owner open_id');
    return join(bucket, 'u', assistantOwnerOpenId, safeMessageId);
  }
  return join(bucket, safeMessageId);
}

/** Per-bot attachment bucket writable by in-sandbox tools such as `quoted`. */
export function getAttachmentsDir(larkAppId: string, messageId: string, assistantOwnerOpenId?: string): string {
  const bucket = join(attachmentsRoot(), assertSafeAppId(larkAppId));
  const safeMessageId = assertSafeMessageId(messageId);
  // 个人助理模式：按 owner 分桶（attachments/<appId>/u/<open_id>/<messageId>），沙盒只授
  // owner 自己的桶。open_id 形状在这里再校验一次——它要拼进路径。
  if (assistantOwnerOpenId !== undefined) {
    if (!/^ou_[a-f0-9]{32}$/.test(assistantOwnerOpenId)) throw new Error('attachments: invalid assistant owner open_id');
    return join(bucket, 'u', assistantOwnerOpenId, safeMessageId);
  }
  return join(bucket, safeMessageId);
}
