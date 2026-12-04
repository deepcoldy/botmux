import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { canonicalDingtalkPath, dingtalkConfigId, dingtalkPrivateDirectoryExists } from './discovery.js';
import { dingtalkFleetMemberName } from '../contract/fleet-member.js';
import type { DingtalkLogStreamDto } from '../contract/dashboard-dto.js';

export interface DingtalkLogTarget {
  file: string;
  root: string;
  /** Trusted host fleet log directory, never a browser-supplied pathname. */
  logDir: string;
  source: 'gateway' | 'core';
}

/** Directory registration, not config/desired JSON, authorizes log discovery.
 * Validate the raw path before canonicalization can hide a private-tree link.
 * Host/HOME aliases above the private root remain supported.
 */
export function resolveDingtalkLogFiles(input: DingtalkLogTarget & { lines?: number }): { out: string; err: string } {
  try {
    if (input.source !== 'gateway' && input.source !== 'core') throw new Error();
    if (!dingtalkPrivateDirectoryExists(dirname(resolve(input.file)), input.root)) throw new Error();
    const root = canonicalDingtalkPath(input.root);
    const file = canonicalDingtalkPath(input.file);
    const parts = relative(root, file).split(sep);
    if (parts.length !== 3 || parts[0] !== 'connections' || !/^[a-f0-9]{64}$/.test(parts[1]!)
      || parts[2] !== 'config.json' || !dingtalkPrivateDirectoryExists(dirname(file), root)) throw new Error();
    const base = input.source === 'core' ? join(dirname(file), 'core')
      : join(resolve(input.logDir), dingtalkFleetMemberName(dingtalkConfigId(file)));
    return { out: `${base}-out.log`, err: `${base}-err.log` };
  } catch { throw new Error('dingtalk_log_target_invalid'); }
}

/** Trim only incomplete UTF-8 sequences introduced at the tail window edges.
 * Invalid bytes in the original log still use the decoder's normal replacement
 * semantics; no extra read beyond the byte budget is needed.
 */
function utf8Window(buffer: Buffer): { text: string; trimmed: boolean } {
  let start = 0, end = buffer.length;
  while (start < end && (buffer[start]! & 0xc0) === 0x80) start++;
  let lead = end - 1;
  while (lead >= start && (buffer[lead]! & 0xc0) === 0x80) lead--;
  if (lead >= start) {
    const byte = buffer[lead]!;
    const width = byte >= 0xc2 && byte <= 0xdf ? 2
      : byte >= 0xe0 && byte <= 0xef ? 3 : byte >= 0xf0 && byte <= 0xf4 ? 4 : 1;
    if (end - lead < width) end = lead;
  }
  return { text: buffer.subarray(start, end).toString('utf8'), trimmed: start > 0 || end < buffer.length };
}

function readStream(file: string, lines: number): DingtalkLogStreamDto {
  let fd: number | undefined;
  try {
    // A dangling link must be unreadable, not mistaken for an absent stream.
    if (!lstatSync(file).isFile()) return { status: 'unreadable', text: '', truncated: false };
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error();
    const size = Math.min(stat.size, 256 * 1024);
    const buffer = Buffer.alloc(size);
    let length = 0;
    while (length < size) {
      const count = readSync(fd, buffer, length, size - length, stat.size - size + length);
      if (!count) break;
      length += count;
    }
    const decoded = utf8Window(buffer.subarray(0, length));
    // Preserve CLI v2 split/slice behavior, including a final empty LF segment.
    const parts = decoded.text.split('\n');
    return {
      status: 'ok', text: parts.slice(-lines).join('\n'),
      truncated: stat.size > size || length < size || decoded.trimmed || parts.length > lines,
    };
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable', text: '', truncated: false };
  } finally {
    // Diagnostic reads must not leak a raw path-bearing close error.
    if (fd !== undefined) { try { closeSync(fd); } catch { /* best-effort close */ } }
  }
}

export function readDingtalkLogStreams(input: DingtalkLogTarget & { lines: number }): {
  out: DingtalkLogStreamDto; err: DingtalkLogStreamDto;
} {
  if (!Number.isInteger(input.lines) || input.lines < 1 || input.lines > 2000) throw new Error('dingtalk_log_lines_invalid');
  const files = resolveDingtalkLogFiles(input);
  return { out: readStream(files.out, input.lines), err: readStream(files.err, input.lines) };
}
