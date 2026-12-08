import { createHash } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync,
  openSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { readBoundedFileSync } from '../utils/bounded-file.js';
import { isTraceSecretKey, scrubTraceArtifactText } from './oncall-trace-scrub.js';

export const maxArtifactBytes = 1024 * 1024;
const noFollow = constants.O_NOFOLLOW | constants.O_NONBLOCK;

export function safeTraceTurnId(turnId: string): string {
  if (/^[a-zA-Z0-9_-]{1,80}$/.test(turnId) && !turnId.startsWith('sha256-')
    && scrubTraceArtifactText(turnId) === turnId) return turnId;
  return 'sha256-' + createHash('sha256').update(JSON.stringify(turnId)).digest('hex');
}

/** Keep a UTF-8 prefix without splitting a code point or materializing the
 * entire original string as a Buffer. */
export function boundedTraceText(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text.slice(0, maxBytes + 1));
  if (bytes.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while ((bytes[end]! & 0xc0) === 0x80) end--;
  return { text: bytes.toString('utf8', 0, end), truncated: true };
}

export function traceLabel(text: string, maxBytes: number): string {
  return boundedTraceText(scrubTraceArtifactText(text), maxBytes).text.replace(/[\u0000-\u001f\u007f]/g, ' ');
}

function prepareJsonValue(value: unknown): { json: string; text: string; truncated: boolean } {
  let truncated = false;
  function scrub(item: unknown, depth: number): unknown {
    if (typeof item === 'string') return scrubTraceArtifactText(item);
    if (!item || typeof item !== 'object') return item;
    if (depth >= 64) { truncated = true; return '[truncated]'; }
    if (Array.isArray(item)) return item.map(entry => scrub(entry, depth + 1));
    return Object.fromEntries(Object.entries(item).map(([key, entry]) => [
      scrubTraceArtifactText(key), isTraceSecretKey(key) ? '<redacted>' : scrub(entry, depth + 1),
    ]));
  }
  const clean = scrub(value, 0);
  const json = JSON.stringify(clean ?? null);
  return { json, text: typeof clean === 'string' ? clean : json, truncated };
}

function fitJsonValue(value: ReturnType<typeof prepareJsonValue>, budget: number): { json: string; truncated: boolean } {
  if (Buffer.byteLength(value.json) <= budget) return value;

  // Truncated structured payloads are represented as a JSON text prefix. The
  // original type is preserved whenever the complete value fits.
  let prefix = boundedTraceText(value.text, budget - 2).text;
  let encoded = JSON.stringify(prefix);
  if (Buffer.byteLength(encoded) > budget) {
    let low = 0;
    let high = prefix.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (Buffer.byteLength(JSON.stringify(prefix.slice(0, middle))) <= budget) low = middle;
      else high = middle - 1;
    }
    if (low > 0 && /[\uD800-\uDBFF]/.test(prefix[low - 1]!)) low--;
    prefix = prefix.slice(0, low);
    encoded = JSON.stringify(prefix);
  }
  return { json: encoded, truncated: true };
}

export function encodeTraceArtifact(
  header: object, fields: Record<string, unknown>, alreadyTruncated = false,
): string {
  const base = JSON.stringify(header).slice(0, -1);
  const entries = Object.entries(fields);
  const space = maxArtifactBytes - Buffer.byteLength(base + ',"truncated":false}\n')
    - entries.reduce((bytes, [key]) => bytes + Buffer.byteLength(JSON.stringify(key)) + 2, 0);
  const prepared = entries.map(([, value]) => prepareJsonValue(value));
  const sizes = prepared.map(value => Buffer.byteLength(value.json));
  const fits = sizes.reduce((total, bytes) => total + bytes, 0) <= space;
  const whole = prepared.map((value, i) => {
    // Input and output each get useful space when both are large, and either
    // one can borrow the unused space from a small counterpart.
    const budget = fits || entries.length === 1 ? space : Math.max(Math.floor(space / 2), space - sizes[1 - i]!);
    return fitJsonValue(value, budget);
  });
  return base + entries.map(([key], i) => `,${JSON.stringify(key)}:${whole[i]!.json}`).join('')
    + `,"truncated":${alreadyTruncated || whole.some(value => value.truncated)}}\n`;
}

function statIfPresent(path: string) {
  try { return lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

/** Publish a complete file without replacing an existing leaf. Writers hold
 * the session lock and pass a descriptor-anchored directory on Linux. */
export function persistTraceArtifact(
  dir: string, dirFd: number | undefined, leaf: string, encode: () => string,
): Record<string, unknown> {
  const path = join(dir, leaf);
  // One reserved staging name per leaf lets a retry finish unlinking after a
  // crash in the link -> unlink window. Neither operation follows symlinks.
  const staged = path + '.pending';
  const existing = statIfPresent(path);
  const leftover = statIfPresent(staged);
  if (leftover) {
    if (existing?.isFile() && existing.nlink === 2 && leftover.dev === existing.dev && leftover.ino === existing.ino) {
      unlinkSync(staged);
    } else if (!existing) {
      unlinkSync(staged);
    }
  }
  if (!existing) {
    const data = encode();
    const fd = openSync(staged, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
    try {
      try {
        fchmodSync(fd, 0o600);
        writeFileSync(fd, data);
        fsyncSync(fd);
        const stat = fstatSync(fd);
        const entry = lstatSync(staged);
        if (!stat.isFile() || stat.nlink !== 1 || entry.dev !== stat.dev || entry.ino !== stat.ino) {
          throw new Error('trace_artifact_staging_changed');
        }
        linkSync(staged, path);
      } finally { closeSync(fd); }
    } finally { unlinkSync(staged); }
  }
  if (dirFd !== undefined) fsyncSync(dirFd);
  const fd = openSync(path, constants.O_RDONLY | noFollow);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) throw new Error('invalid_trace_artifact');
    const bytes = readBoundedFileSync(fd, maxArtifactBytes);
    if (!bytes) throw new Error('trace_artifact_too_large');
    return JSON.parse(bytes.toString('utf8'));
  } finally { closeSync(fd); }
}
