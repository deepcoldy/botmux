/**
 * Inbound WeCom media: the images and files a user sends, fetched and decrypted
 * by the gateway and saved where the managed core's CLI can read them.
 *
 * In long-connection mode every media item carries its own `aeskey` (unlike the
 * callback-URL mode's shared EncodingAESKey). The download URL is valid for five
 * minutes. The bytes are AES-256-CBC: the key is the base64-decoded aeskey (32
 * bytes), the IV its first 16 bytes, and the plaintext is PKCS#7-padded to a
 * multiple of 32 bytes — so padding is removed by hand, not by the cipher's
 * 16-byte PKCS#7 check. (developer.work.weixin.qq.com/document/path/101463)
 *
 * Files land in `<core data dir>/attachments/<core bot id>/wecom-<msgid>/`: the
 * same per-bot bucket Feishu downloads use (core/attachment-path.ts), so the
 * dedicated core's startup prune (core/attachment-prune.ts) reclaims them like
 * any other inbound attachment. Nothing here is told by the user where to write.
 */
import { createDecipheriv, createHash } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { WecomAttachment } from '../protocol/types.js';

/** One downloaded attachment, as the turn's task instruction lists it. */
export interface WecomLocalAttachment {
  type: 'image' | 'file';
  path: string;
  name: string;
  mimeType?: string;
  /** Taken from the message the user quoted, not the message itself. */
  quoted?: boolean;
}

export interface WecomMediaOptions {
  /** The core bot's attachment bucket: `<core data dir>/attachments/<core bot id>`. */
  dir: string;
  /** Tests only (production: global fetch). */
  download?: typeof fetch;
  /** Per-item size cap; defaults to WECOM_MEDIA_MAX_BYTES. */
  maxBytes?: number;
}

/** Largest single image or file the gateway accepts. */
export const WECOM_MEDIA_MAX_BYTES = 20 * 1024 * 1024;
/** Most items one message may carry into a turn. */
export const WECOM_MEDIA_MAX_ITEMS = 10;
const DOWNLOAD_TIMEOUT_MS = 30_000;

export class WecomMediaError extends Error {
  constructor(readonly reason: 'too_many' | 'too_large' | 'download' | 'decrypt', message: string) {
    super(message);
  }
}

/** Decrypt one media payload with its own aeskey (see the module header). */
export function decryptWecomMedia(data: Buffer, aesKey: string): Buffer {
  const key = Buffer.from(aesKey, 'base64');
  if (key.length !== 32) {
    throw new WecomMediaError('decrypt', 'aeskey is not 32 bytes');
  }
  if (data.length === 0 || data.length % 16 !== 0) {
    throw new WecomMediaError('decrypt', 'ciphertext is not a whole number of blocks');
  }
  const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16));
  decipher.setAutoPadding(false);
  const plain = Buffer.concat([decipher.update(data), decipher.final()]);
  const pad = plain[plain.length - 1];
  if (pad < 1 || pad > 32 || pad > plain.length) {
    throw new WecomMediaError('decrypt', 'bad padding');
  }
  for (let i = plain.length - pad; i < plain.length; i++) {
    if (plain[i] !== pad) {
      throw new WecomMediaError('decrypt', 'bad padding');
    }
  }
  return plain.subarray(0, plain.length - pad);
}

/** The image format of `data` from its magic bytes, or undefined. */
export function sniffImage(data: Buffer): { mimeType: string; ext: string } | undefined {
  const starts = (...bytes: number[]) => bytes.every((b, i) => data[i] === b);
  if (starts(0xff, 0xd8, 0xff)) return { mimeType: 'image/jpeg', ext: 'jpg' };
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return { mimeType: 'image/png', ext: 'png' };
  if (starts(0x47, 0x49, 0x46, 0x38)) return { mimeType: 'image/gif', ext: 'gif' };
  if (starts(0x52, 0x49, 0x46, 0x46) && data.subarray(8, 12).toString('latin1') === 'WEBP') return { mimeType: 'image/webp', ext: 'webp' };
  if (starts(0x42, 0x4d)) return { mimeType: 'image/bmp', ext: 'bmp' };
  return undefined;
}

/** A file name from Content-Disposition as one safe path segment, or undefined. */
export function contentDispositionName(header: string | null): string | undefined {
  if (!header) return undefined;
  let name: string | undefined;
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(header);
  if (star) {
    try {
      name = decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
    } catch {
      name = undefined;
    }
  }
  if (!name) {
    const plain = /filename\s*=\s*"([^"]*)"|filename\s*=\s*([^;]+)/.exec(header);
    name = (plain?.[1] ?? plain?.[2])?.trim();
  }
  if (!name) return undefined;
  const safe = basename(name.replace(/\0/g, '').replace(/\\/g, '/')).trim();
  return safe && safe !== '.' && safe !== '..' ? safe.slice(0, 200) : undefined;
}

/**
 * The managed core's per-bot attachment bucket: `attachmentsRoot()` of a core
 * whose data dir is `stateDir` (core/attachment-path.ts), then the core bot id —
 * the bucket that core's startup prune scans for its bot.
 */
export function wecomCoreAttachmentsDir(stateDir: string, coreBotId: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(coreBotId) || /^\.+$/.test(coreBotId)) {
    throw new Error(`wecom: unsafe core bot id for an attachment bucket: ${JSON.stringify(coreBotId)}`);
  }
  return join(resolve(stateDir), 'attachments', coreBotId);
}

/** A message id as a directory name; anything unusual is hashed. */
function messageDirName(messageId: string): string {
  return /^[A-Za-z0-9_-]{1,128}$/.test(messageId)
    ? `wecom-${messageId}`
    : `wecom-${createHash('sha256').update(messageId).digest('hex').slice(0, 32)}`;
}

async function readCapped(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new WecomMediaError('too_large', `${declared} bytes`);
  }
  if (!response.body) {
    return Buffer.alloc(0);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new WecomMediaError('too_large', `over ${maxBytes} bytes`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/** One item's bytes, downloaded and decrypted, with what names it. */
async function fetchOne(
  item: WecomAttachment,
  download: typeof fetch,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ data: Buffer; disposition: string | null }> {
  let response: Response;
  try {
    response = await download(item.url, { redirect: 'follow', signal });
  } catch (error) {
    throw new WecomMediaError('download', error instanceof Error ? error.message : String(error));
  }
  if (!response.ok) {
    throw new WecomMediaError('download', `HTTP ${response.status}`);
  }
  const raw = await readCapped(response, maxBytes + 32);
  const data = item.aesKey ? decryptWecomMedia(raw, item.aesKey) : raw;
  if (data.length > maxBytes) {
    throw new WecomMediaError('too_large', `${data.length} bytes`);
  }
  return { data, disposition: response.headers.get('content-disposition') };
}

/**
 * Download, decrypt and save the attachments of one message (and of the message
 * it quotes). The caller holds the bridge's single state lane, so the items are
 * fetched in parallel under one deadline for the whole message. All or nothing:
 * a failure stops the other downloads, removes this message's directory and
 * leaves no partial list to the caller, which refuses the turn.
 */
export async function saveWecomAttachments(
  messageId: string,
  items: ReadonlyArray<WecomAttachment & { quoted?: boolean }>,
  options: WecomMediaOptions,
): Promise<WecomLocalAttachment[]> {
  if (items.length > WECOM_MEDIA_MAX_ITEMS) {
    throw new WecomMediaError('too_many', `${items.length} items`);
  }
  const maxBytes = options.maxBytes ?? WECOM_MEDIA_MAX_BYTES;
  const download = options.download ?? fetch;
  const failed = new AbortController();
  const signal = AbortSignal.any([failed.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
  let fetched: Array<{ data: Buffer; disposition: string | null }>;
  try {
    fetched = await Promise.all(items.map(item => fetchOne(item, download, maxBytes, signal).catch((error: unknown) => {
      failed.abort();
      throw error;
    })));
  } catch (error) {
    throw error instanceof WecomMediaError
      ? error
      : new WecomMediaError('download', error instanceof Error ? error.message : String(error));
  }
  const dir = join(options.dir, messageDirName(messageId));
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Explicitly: an inherited ACL or umask can widen what mkdir/write were asked for.
    chmodSync(dir, 0o700);
    const saved: WecomLocalAttachment[] = [];
    const used = new Set<string>();
    let imageN = 0, fileN = 0;
    items.forEach((item, index) => {
      const { data, disposition } = fetched[index];
      const image = sniffImage(data);
      const name = item.type === 'image'
        ? `image-${++imageN}.${image?.ext ?? 'bin'}`
        : contentDispositionName(disposition) ?? `file-${++fileN}`;
      let unique = name;
      for (let i = 2; used.has(unique); i++) {
        unique = `${i}-${name}`;
      }
      used.add(unique);
      const path = join(dir, unique);
      writeFileSync(path, data, { mode: 0o600 });
      chmodSync(path, 0o600);
      saved.push({
        type: item.type,
        path,
        name: unique,
        ...(image ? { mimeType: image.mimeType } : {}),
        ...(item.quoted ? { quoted: true } : {}),
      });
    });
    return saved;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Remove the whole per-message directory after a downloaded set is rejected
 * before admission (`/stop` mid-download, repo/quota refusal). All items of one
 * message live in the same `wecom-<msgid>` directory; no task references them.
 */
export function discardWecomAttachments(attachments: readonly WecomLocalAttachment[]): void {
  const first = attachments[0];
  if (!first) return;
  rmSync(dirname(first.path), { recursive: true, force: true });
}

/** The `<attachments>` list a turn's task instruction carries (the shape Feishu turns use). */
export function wecomAttachmentsBlock(attachments: readonly WecomLocalAttachment[]): string {
  let imageN = 0, fileN = 0;
  const lines = attachments.map(a => {
    const n = a.type === 'image' ? ++imageN : ++fileN;
    const mime = a.mimeType ? ` mime_type="${xmlEscape(a.mimeType)}"` : '';
    const quoted = a.quoted ? ' source="quote"' : '';
    return `  <${a.type} n="${n}" path="${xmlEscape(a.path)}"${mime}${quoted} />`;
  });
  return `<attachments>\n${lines.join('\n')}\n</attachments>`;
}
