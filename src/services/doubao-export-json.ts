import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { wholeInputHash } from './codex-bridge-queue.js';

/** A fixed-width digest sequence proves the complete ordered query history
 * without retaining every historical prompt. */
export class DoubaoQueryHistory {
  private readonly hash = createHash('sha256');
  private final: string | undefined;
  count = 0;

  add(query: string): { index: number; hash: string } {
    if (this.final !== undefined) throw new Error('doubao_export_history_closed');
    const hash = wholeInputHash(query);
    this.hash.update(hash, 'ascii');
    return { index: this.count++, hash };
  }

  digest(): string {
    return this.final ??= this.hash.digest('hex');
  }
}

export interface DoubaoExportSnapshot {
  kind: 'doubao-export-snapshot-v1';
  queryCount: number;
  queryHistoryHash: string;
  targetQueryHash?: string;
  targetResponse?: string;
}

export function isDoubaoExportSnapshot(value: unknown): value is DoubaoExportSnapshot {
  if (!value || typeof value !== 'object') return false;
  const snapshot = value as Partial<DoubaoExportSnapshot>;
  return snapshot.kind === 'doubao-export-snapshot-v1'
    && Number.isSafeInteger(snapshot.queryCount) && (snapshot.queryCount ?? -1) >= 0
    && typeof snapshot.queryHistoryHash === 'string' && /^[a-f0-9]{64}$/.test(snapshot.queryHistoryHash)
    && (snapshot.targetQueryHash === undefined || typeof snapshot.targetQueryHash === 'string')
    && (snapshot.targetResponse === undefined || typeof snapshot.targetResponse === 'string');
}

/** One export row may be large, but aggregate memory stays bounded by this row
 * limit rather than by the session's total history. */
export const DOUBAO_EXPORT_MAX_ROW_BYTES = 16 * 1024 * 1024;
const JSON_WHITESPACE = new Set([0x20, 0x09, 0x0a, 0x0d]);

/** Parse the top-level array one object at a time. JSON.parse still validates
 * each complete row (including escapes/nesting); the outer scanner only finds
 * its byte boundary and never guesses from a partial object. */
export function parseDoubaoExportFile(path: string, targetIndex: number): DoubaoExportSnapshot {
  if (!Number.isSafeInteger(targetIndex) || targetIndex < 0) throw new Error('doubao_export_invalid');
  const history = new DoubaoQueryHistory();
  let targetQueryHash: string | undefined;
  let targetResponse: string | undefined;
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    if (!fstatSync(fd).isFile()) throw new Error('doubao_export_invalid');
    let state: 'array' | 'value' | 'row' | 'separator' | 'done' = 'array';
    let complete = false;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let rowParts: Buffer[] = [];
    let rowBytes = 0;
    const appendRow = (part: Buffer): void => {
      if (part.length === 0) return;
      rowBytes += part.length;
      if (rowBytes > DOUBAO_EXPORT_MAX_ROW_BYTES) throw new Error('doubao_export_unavailable');
      rowParts.push(Buffer.from(part));
    };
    const finishRow = (): void => {
      let row: unknown;
      try { row = JSON.parse(Buffer.concat(rowParts, rowBytes).toString('utf8')); }
      catch { throw new Error('doubao_export_invalid'); }
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('doubao_export_invalid');
      const record = row as { query?: unknown; response?: unknown };
      if (typeof record.query !== 'string' || typeof record.response !== 'string') {
        throw new Error('doubao_export_invalid');
      }
      const current = history.add(record.query);
      if (current.index === targetIndex) {
        targetQueryHash = current.hash;
        targetResponse = record.response;
      }
      rowParts = [];
      rowBytes = 0;
    };
    const buf = Buffer.alloc(64 * 1024);
    for (;;) {
      const bytes = readSync(fd, buf, 0, buf.length, null);
      if (bytes === 0) break;
      const chunk = buf.subarray(0, bytes);
      let rowSegmentStart = state === 'row' ? 0 : -1;
      for (let i = 0; i < chunk.length; i++) {
        const byte = chunk[i]!;
        if (state === 'row') {
          if (inString) {
            if (escaped) escaped = false;
            else if (byte === 0x5c) escaped = true;
            else if (byte === 0x22) inString = false;
            continue;
          }
          if (byte === 0x22) { inString = true; continue; }
          if (byte === 0x7b || byte === 0x5b) { depth++; continue; }
          if (byte !== 0x7d && byte !== 0x5d) continue;
          depth--;
          if (depth !== 0) continue;
          appendRow(chunk.subarray(rowSegmentStart, i + 1));
          rowSegmentStart = -1;
          finishRow();
          state = 'separator';
          continue;
        }
        if (JSON_WHITESPACE.has(byte)) continue;
        if (state === 'array') {
          if (byte !== 0x5b) throw new Error('doubao_export_invalid');
          state = 'value';
          continue;
        }
        if (state === 'value') {
          if (byte === 0x5d && history.count === 0) { state = 'done'; complete = true; continue; }
          if (byte !== 0x7b) throw new Error('doubao_export_invalid');
          state = 'row';
          depth = 1;
          inString = false;
          escaped = false;
          rowParts = [];
          rowBytes = 0;
          rowSegmentStart = i;
          continue;
        }
        if (state === 'separator') {
          if (byte === 0x2c) { state = 'value'; continue; }
          if (byte === 0x5d) { state = 'done'; complete = true; continue; }
          throw new Error('doubao_export_invalid');
        }
        throw new Error('doubao_export_invalid');
      }
      if (state === 'row' && rowSegmentStart >= 0) appendRow(chunk.subarray(rowSegmentStart));
    }
    if (!complete) throw new Error('doubao_export_invalid');
    return {
      kind: 'doubao-export-snapshot-v1',
      queryCount: history.count,
      queryHistoryHash: history.digest(),
      ...(targetQueryHash !== undefined ? { targetQueryHash } : {}),
      ...(targetResponse !== undefined ? { targetResponse } : {}),
    };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
