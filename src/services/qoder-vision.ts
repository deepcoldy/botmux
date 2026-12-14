import { closeSync, constants as fsConstants, fstatSync, openSync, readSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import type { QoderImagePromptBlock } from './qoder-acp.js';

export const QODER_VISION_MAX_IMAGES = 8;
export const QODER_VISION_MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const QODER_VISION_MAX_TOTAL_BYTES = 12 * 1024 * 1024;
export const QODER_VISION_MAX_PATH_LENGTH = 4096;

const READ_CHUNK_BYTES = 64 * 1024;

export type QoderSupportedImageMimeType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

/**
 * Detect image MIME type strictly from binary magic bytes (never trusting file extensions).
 */
export function detectQoderImageMimeType(buf: Uint8Array): QoderSupportedImageMimeType | undefined {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8
    && buf[0] === 0x89
    && buf[1] === 0x50
    && buf[2] === 0x4e
    && buf[3] === 0x47
    && buf[4] === 0x0d
    && buf[5] === 0x0a
    && buf[6] === 0x1a
    && buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  // GIF: GIF87a or GIF89a
  if (
    buf.length >= 6
    && buf[0] === 0x47
    && buf[1] === 0x49
    && buf[2] === 0x46
    && buf[3] === 0x38
    && (buf[4] === 0x37 || buf[4] === 0x39)
    && buf[5] === 0x61
  ) {
    return 'image/gif';
  }
  // WebP: RIFF....WEBP
  if (
    buf.length >= 12
    && buf[0] === 0x52
    && buf[1] === 0x49
    && buf[2] === 0x46
    && buf[3] === 0x46
    && buf[8] === 0x57
    && buf[9] === 0x45
    && buf[10] === 0x42
    && buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  return undefined;
}

function isValidLocalImagePathString(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.length > 0
    && value.length <= QODER_VISION_MAX_PATH_LENGTH
    && !/[\x00-\x1f\x7f]/.test(value)
    && isAbsolute(value)
  );
}

/**
 * Parse and bound `frame.localImages` from a framed runner input payload.
 * Never throws: malformed entries are skipped with diagnostic warnings so text turns degrade safely.
 */
export function parseQoderLocalImagePaths(
  raw: unknown,
  onWarning?: (message: string) => void,
  maxImages = QODER_VISION_MAX_IMAGES,
): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    onWarning?.('ignoring invalid localImages field (expected array)');
    return undefined;
  }
  const paths: string[] = [];
  const seen = new Set<string>();
  const cap = Math.max(0, Math.floor(maxImages));
  for (const item of raw) {
    if (typeof item !== 'string') {
      onWarning?.('skipping non-string localImages entry');
      continue;
    }
    const trimmed = item.trim();
    if (!isValidLocalImagePathString(trimmed)) {
      onWarning?.('skipping invalid localImages path (must be a clean absolute path)');
      continue;
    }
    if (seen.has(trimmed)) continue;
    if (paths.length >= cap) {
      onWarning?.(`truncating localImages at limit (${cap})`);
      break;
    }
    seen.add(trimmed);
    paths.push(trimmed);
  }
  return paths.length > 0 ? paths : undefined;
}

function safeImageLabel(filePath: string): string {
  const name = basename(filePath).replace(/[\x00-\x1f\x7f]/g, '');
  return name.slice(0, 128) || '<image>';
}

function readBoundedRegularFile(fd: number, maxBytes: number): { ok: true; data: Buffer } | { ok: false; reason: string } {
  const chunks: Buffer[] = [];
  let total = 0;
  const scratch = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(1, maxBytes + 1)));
  while (true) {
    const remainingWithSentinel = (maxBytes + 1) - total;
    if (remainingWithSentinel <= 0) {
      return { ok: false, reason: `exceeds ${maxBytes} byte limit` };
    }
    const toRead = Math.min(scratch.length, remainingWithSentinel);
    let bytesRead: number;
    try {
      bytesRead = readSync(fd, scratch, 0, toRead, null);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      return { ok: false, reason: `read error (${code ?? (err instanceof Error ? err.message : String(err))})` };
    }
    if (bytesRead <= 0) break;
    total += bytesRead;
    if (total > maxBytes) {
      return { ok: false, reason: `exceeds ${maxBytes} byte limit` };
    }
    chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
  }
  if (total === 0) {
    return { ok: false, reason: 'empty file' };
  }
  return { ok: true, data: chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total) };
}

export interface LoadQoderLocalImagesOptions {
  maxImages?: number;
  maxImageBytes?: number;
  maxTotalBytes?: number;
  onWarning?: (message: string) => void;
}

/**
 * Safely read, validate (O_NOFOLLOW | O_NONBLOCK, regular file, bounded bytes, magic-byte MIME),
 * and base64-encode local image files into ACP `QoderImagePromptBlock` entries.
 * Invalid/unreadable/unsafe paths are skipped with diagnostic warnings rather than throwing.
 */
export function loadQoderLocalImages(
  paths: readonly string[],
  opts: LoadQoderLocalImagesOptions = {},
): QoderImagePromptBlock[] {
  const maxImages = Math.max(0, Math.floor(opts.maxImages ?? QODER_VISION_MAX_IMAGES));
  const maxImageBytes = Math.max(1, Math.floor(opts.maxImageBytes ?? QODER_VISION_MAX_IMAGE_BYTES));
  const maxTotalBytes = Math.max(1, Math.floor(opts.maxTotalBytes ?? QODER_VISION_MAX_TOTAL_BYTES));
  const onWarning = opts.onWarning;

  if (maxImages === 0 || paths.length === 0) return [];

  const openFlags = fsConstants.O_RDONLY
    | (fsConstants.O_NOFOLLOW ?? 0)
    | (fsConstants.O_NONBLOCK ?? 0);

  const blocks: QoderImagePromptBlock[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  for (const rawPath of paths) {
    if (blocks.length >= maxImages) {
      onWarning?.(`skipping remaining localImages (max ${maxImages} reached)`);
      break;
    }
    if (typeof rawPath !== 'string') {
      onWarning?.('skipping non-string local image path');
      continue;
    }
    const filePath = rawPath.trim();
    if (!isValidLocalImagePathString(filePath)) {
      onWarning?.('skipping invalid local image path (must be a clean absolute path)');
      continue;
    }
    if (seen.has(filePath)) continue;
    seen.add(filePath);

    const label = safeImageLabel(filePath);
    const remainingBudget = maxTotalBytes - totalBytes;
    if (remainingBudget <= 0) {
      onWarning?.(`skipping ${label}: total image byte budget (${maxTotalBytes} bytes) exhausted`);
      break;
    }

    let fd: number;
    try {
      fd = openSync(filePath, openFlags);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const reason = code === 'ELOOP' ? 'symlink refused' : (code ?? (err instanceof Error ? err.message : String(err)));
      onWarning?.(`skipping ${label}: cannot open (${reason})`);
      continue;
    }

    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) {
        onWarning?.(`skipping ${label}: not a regular file`);
        continue;
      }
      if (stat.size <= 0) {
        onWarning?.(`skipping ${label}: empty file`);
        continue;
      }
      if (stat.size > maxImageBytes) {
        onWarning?.(`skipping ${label}: size ${stat.size} exceeds per-image limit (${maxImageBytes} bytes)`);
        continue;
      }
      if (stat.size > remainingBudget) {
        onWarning?.(`skipping ${label}: size ${stat.size} exceeds remaining total byte budget (${remainingBudget} bytes)`);
        continue;
      }

      const readResult = readBoundedRegularFile(fd, Math.min(maxImageBytes, remainingBudget));
      if (!readResult.ok) {
        onWarning?.(`skipping ${label}: ${readResult.reason}`);
        continue;
      }

      const mimeType = detectQoderImageMimeType(readResult.data);
      if (!mimeType) {
        onWarning?.(`skipping ${label}: unsupported or unrecognized image magic bytes`);
        continue;
      }

      totalBytes += readResult.data.length;
      blocks.push({
        type: 'image',
        mimeType,
        data: readResult.data.toString('base64'),
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      onWarning?.(`skipping ${label}: validation failed (${code ?? (err instanceof Error ? err.message : String(err))})`);
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error on already-handled fd.
      }
    }
  }

  return blocks;
}
