import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../config.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { scanJsonlFromFd } from './jsonl-cursor.js';
import type { TriggerAction, TriggerErrorCode } from './trigger-types.js';

export interface TriggerLogEntry {
  triggerId: string;
  connectorId?: string;
  actor?: 'owner';
  sourceName?: string;
  requestId?: string;
  action: TriggerAction | 'failed';
  status: 'ok' | 'error';
  error?: string;
  errorCode?: TriggerErrorCode;
  request?: TriggerLogRequest;
  target?: TriggerLogTarget;
  response?: TriggerLogResponse;
  createdAt: string;
}

export interface TriggerLogRequest {
  method: string;
  path: string;
  query: Record<string, string | string[]>;
  headers?: Record<string, string | string[]>;
  remoteAddress?: string;
  bodyBytes?: number;
  payload?: unknown;
  payloadStored?: boolean;
  payloadOmittedReason?: 'disabled' | 'too_large' | 'not_available';
}

export interface TriggerLogTarget {
  kind?: 'turn' | 'workflow';
  mode?: 'dynamic' | 'fixed' | 'new-group';
  botId?: string;
  chatId?: string;
  sessionId?: string;
  rootMessageId?: string;
  workflowId?: string;
}

export interface TriggerLogResponse {
  httpStatus: number;
  durationMs: number;
  sessionId?: string;
  workflowRunId?: string;
  chatId?: string;
}

export interface TriggerLogListOptions {
  limit?: number;
  offset?: number;
  connectorId?: string;
  status?: TriggerLogEntry['status'];
  errorCode?: TriggerErrorCode;
  method?: string;
  action?: TriggerLogEntry['action'];
  query?: string;
  since?: string | Date;
}

export interface TriggerLogPage {
  logs: TriggerLogEntry[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

export interface TriggerLogOverview {
  total: number;
  ok: number;
  error: number;
  successRate: number;
  avgDurationMs?: number;
  p95DurationMs?: number;
  lastTriggeredAt?: string;
}

export interface TriggerLogStats {
  connectorId?: string;
  total: number;
  ok: number;
  error: number;
  actions: Partial<Record<TriggerLogEntry['action'], number>>;
  errorCodes: Partial<Record<TriggerErrorCode, number>>;
  lastTriggeredAt?: string;
  lastOkAt?: string;
  lastErrorAt?: string;
  lastError?: string;
  lastErrorCode?: TriggerErrorCode;
}

export interface TriggerLogPruneResult {
  before: number;
  after: number;
  deleted: number;
}

export type TriggerLogRetentionPolicy = Record<string, number>;

interface StatFingerprint {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface CachedTriggerLogRecord {
  entry: TriggerLogEntry;
  createdMs: number;
  rawLine: string;
  canonical?: boolean;
  searchTextLower?: string;
}

interface TriggerLogFileCache {
  fp: string;
  stat: StatFingerprint;
  committedOffset: number;
  trailingRecord?: CachedTriggerLogRecord;
  boundaryHead?: Buffer;
  boundaryTail?: Buffer;
  records: CachedTriggerLogRecord[];
  estimatedBytes: number;
}

interface CompiledTriggerLogFilter {
  connectorId?: string;
  status?: TriggerLogEntry['status'];
  errorCode?: TriggerErrorCode;
  methodUpper?: string;
  action?: TriggerLogEntry['action'];
  minMs?: number;
  queryLower?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_CACHED_FILES = 16;
const MAX_CACHED_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_KNOWN_SECURE_FILES = 256;
const BOUNDARY_SAMPLE_BYTES = 256;

const fileCache = new Map<string, TriggerLogFileCache>();
let totalCachedBytes = 0;

const knownSecureFiles = new Map<string, { dev: number; ino: number }>();
const activeRetentionPrunes = new Set<string>();

function logPath(dataDir: string = config.session.dataDir): string {
  return join(dataDir, 'trigger-logs.jsonl');
}

function normalizeLimit(limit: unknown, fallback = 100, max = 1000): number {
  const n = typeof limit === 'number' ? limit : Number(limit);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(Math.floor(n), max));
}

function normalizeOffset(offset: unknown): number {
  const n = typeof offset === 'number' ? offset : Number(offset);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.floor(n));
}

function sinceMs(since: string | Date | undefined): number | undefined {
  if (!since) return undefined;
  const ms = since instanceof Date ? since.getTime() : Date.parse(since);
  return Number.isFinite(ms) ? ms : undefined;
}

function toFingerprint(stat: Stats): StatFingerprint {
  return {
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
  };
}

function sameStat(a: StatFingerprint, b: Stats): boolean {
  return a.dev === b.dev
    && a.ino === b.ino
    && a.size === b.size
    && a.mtimeMs === b.mtimeMs
    && a.ctimeMs === b.ctimeMs;
}

function evictFileCache(fp: string): void {
  const prev = fileCache.get(fp);
  if (!prev) return;
  totalCachedBytes = Math.max(0, totalCachedBytes - prev.estimatedBytes);
  fileCache.delete(fp);
}

function touchFileCache(fp: string, entry: TriggerLogFileCache): void {
  fileCache.delete(fp);
  fileCache.set(fp, entry);
}

function storeFileCache(entry: TriggerLogFileCache): void {
  const prev = fileCache.get(entry.fp);
  if (prev) {
    totalCachedBytes = Math.max(0, totalCachedBytes - prev.estimatedBytes);
    fileCache.delete(entry.fp);
  }
  if (entry.estimatedBytes > MAX_CACHED_TOTAL_BYTES) {
    return;
  }
  fileCache.set(entry.fp, entry);
  totalCachedBytes += entry.estimatedBytes;
  while (fileCache.size > MAX_CACHED_FILES || totalCachedBytes > MAX_CACHED_TOTAL_BYTES) {
    const oldestKey = fileCache.keys().next().value;
    if (oldestKey === undefined || oldestKey === entry.fp) break;
    evictFileCache(oldestKey);
  }
}

function rememberSecureFile(fp: string, stat: Pick<Stats, 'dev' | 'ino'>): void {
  knownSecureFiles.delete(fp);
  knownSecureFiles.set(fp, { dev: stat.dev, ino: stat.ino });
  while (knownSecureFiles.size > MAX_KNOWN_SECURE_FILES) {
    const oldest = knownSecureFiles.keys().next().value;
    if (oldest === undefined) break;
    knownSecureFiles.delete(oldest);
  }
}

function readBoundaryHead(fd: number, committedOffset: number): Buffer | undefined {
  if (committedOffset <= 0) return undefined;
  const len = Math.min(BOUNDARY_SAMPLE_BYTES, committedOffset);
  const buf = Buffer.allocUnsafe(len);
  const read = readSync(fd, buf, 0, len, 0);
  return read === len ? buf : buf.subarray(0, read);
}

function readBoundaryTail(fd: number, committedOffset: number): Buffer | undefined {
  if (committedOffset <= 0) return undefined;
  const len = Math.min(BOUNDARY_SAMPLE_BYTES, committedOffset);
  const buf = Buffer.allocUnsafe(len);
  const read = readSync(fd, buf, 0, len, committedOffset - len);
  return read === len ? buf : buf.subarray(0, read);
}

function matchesBoundary(
  fd: number,
  committedOffset: number,
  expectedHead: Buffer | undefined,
  expectedTail: Buffer | undefined,
): boolean {
  if (committedOffset <= 0) return true;
  if (expectedHead && expectedHead.length > 0) {
    const actualHead = Buffer.allocUnsafe(expectedHead.length);
    const readHead = readSync(fd, actualHead, 0, expectedHead.length, 0);
    if (readHead !== expectedHead.length || !actualHead.equals(expectedHead)) return false;
  }
  if (expectedTail && expectedTail.length > 0 && committedOffset > BOUNDARY_SAMPLE_BYTES) {
    const actualTail = Buffer.allocUnsafe(expectedTail.length);
    const readTail = readSync(fd, actualTail, 0, expectedTail.length, committedOffset - expectedTail.length);
    if (readTail !== expectedTail.length || !actualTail.equals(expectedTail)) return false;
  }
  return true;
}

function advanceBoundaryHead(prev: Buffer | undefined, appended: Buffer): Buffer {
  if (prev && prev.length >= BOUNDARY_SAMPLE_BYTES) return prev;
  if (!prev || prev.length === 0) {
    return Buffer.from(appended.subarray(0, Math.min(BOUNDARY_SAMPLE_BYTES, appended.length)));
  }
  const needed = BOUNDARY_SAMPLE_BYTES - prev.length;
  return Buffer.concat([prev, appended.subarray(0, Math.min(needed, appended.length))]);
}

function advanceBoundaryTail(prev: Buffer | undefined, appended: Buffer): Buffer {
  if (appended.length >= BOUNDARY_SAMPLE_BYTES) {
    return Buffer.from(appended.subarray(appended.length - BOUNDARY_SAMPLE_BYTES));
  }
  if (!prev || prev.length === 0) {
    return Buffer.from(appended);
  }
  const combined = Buffer.concat([prev, appended]);
  return combined.length > BOUNDARY_SAMPLE_BYTES
    ? combined.subarray(combined.length - BOUNDARY_SAMPLE_BYTES)
    : combined;
}

/**
 * Returns true only when `line` is guaranteed to match `JSON.stringify(JSON.parse(line))`
 * byte-for-byte, so raw-line text search and prune serialization can skip `JSON.stringify`.
 * Conservatively returns false for whitespace outside strings, `\uXXXX` / `\/` escapes,
 * non-canonical numeric tokens (e.g. `1.0`, `1e2`, `-0`), or numeric object keys that JS
 * reorders on parse.
 */
function isCanonicalJsonLine(line: string): boolean {
  const len = line.length;
  if (len === 0) return false;
  let inString = false;
  let strStart = -1;
  for (let i = 0; i < len; i++) {
    const ch = line.charCodeAt(i);
    if (inString) {
      if (ch === 0x5c /* \ */) {
        i += 1;
        if (i >= len) return false;
        const next = line.charCodeAt(i);
        if (next === 0x2f /* / */ || next === 0x75 /* u */) return false;
      } else if (ch === 0x22 /* " */) {
        inString = false;
        // If this string is an object key followed by ':', reject numeric-index keys
        // because JS engines reorder integer-index keys to the front on JSON.parse.
        if (i + 1 < len && line.charCodeAt(i + 1) === 0x3a /* : */ && strStart >= 0 && i > strStart) {
          const firstKeyChar = line.charCodeAt(strStart);
          if (firstKeyChar >= 0x30 && firstKeyChar <= 0x39) return false;
        }
      }
      continue;
    }
    if (ch === 0x22 /* " */) {
      inString = true;
      strStart = i + 1;
      continue;
    }
    if (ch === 0x20 || ch === 0x09 || ch === 0x0d || ch === 0x0a) return false;
    if (ch === 0x2d /* - */ || (ch >= 0x30 && ch <= 0x39)) {
      const start = i;
      let hasFractionOrExp = false;
      let j = i + 1;
      while (j < len) {
        const c = line.charCodeAt(j);
        if (c >= 0x30 && c <= 0x39) {
          j += 1;
        } else if (c === 0x2e /* . */ || c === 0x65 /* e */ || c === 0x45 /* E */ || c === 0x2b /* + */ || c === 0x2d /* - */) {
          hasFractionOrExp = true;
          j += 1;
        } else {
          break;
        }
      }
      const numLen = j - start;
      if (hasFractionOrExp || numLen > 15 || (ch === 0x2d && numLen === 2 && line.charCodeAt(start + 1) === 0x30)) {
        const token = line.slice(start, j);
        if (String(Number(token)) !== token) return false;
      }
      i = j - 1;
    }
  }
  return !inString;
}

function parseCachedLine(rawLine: string): CachedTriggerLogRecord | undefined {
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  if (line.length === 0) return undefined;
  try {
    const parsed = JSON.parse(line) as TriggerLogEntry;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return {
      entry: parsed,
      createdMs: Date.parse(parsed.createdAt),
      rawLine: line,
    };
  } catch {
    return undefined;
  }
}

function getSearchTextLower(record: CachedTriggerLogRecord): string {
  if (record.searchTextLower !== undefined) return record.searchTextLower;
  if (record.canonical === undefined) {
    record.canonical = isCanonicalJsonLine(record.rawLine);
  }
  const source = record.canonical ? record.rawLine : JSON.stringify(record.entry);
  record.searchTextLower = source.toLowerCase();
  return record.searchTextLower;
}

function getCanonicalLine(record: CachedTriggerLogRecord): string {
  if (record.canonical === undefined) {
    record.canonical = isCanonicalJsonLine(record.rawLine);
  }
  if (!record.canonical) {
    record.rawLine = JSON.stringify(record.entry);
    record.canonical = true;
  }
  return record.rawLine;
}

function normalizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'object') return undefined;
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return normalizeJsonValue((value as { toJSON: () => unknown }).toJSON());
  }
  if (Array.isArray(value)) {
    return value.map(item => {
      const normalized = normalizeJsonValue(item);
      return normalized === undefined ? null : normalized;
    });
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const normalized = normalizeJsonValue(v);
    if (normalized !== undefined) out[k] = normalized;
  }
  return out;
}

function loadCachedTriggerLogRecords(dataDir: string = config.session.dataDir): CachedTriggerLogRecord[] {
  const fp = logPath(dataDir);
  let stat: Stats;
  try {
    stat = statSync(fp);
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      evictFileCache(fp);
      knownSecureFiles.delete(fp);
      return [];
    }
    throw err;
  }

  if (!stat.isFile()) {
    evictFileCache(fp);
    return [];
  }

  const cached = fileCache.get(fp);
  if (cached && sameStat(cached.stat, stat)) {
    touchFileCache(fp, cached);
    return cached.trailingRecord ? [...cached.records, cached.trailingRecord] : cached.records;
  }

  if (stat.size === 0) {
    const emptyCache: TriggerLogFileCache = {
      fp,
      stat: toFingerprint(stat),
      committedOffset: 0,
      records: [],
      estimatedBytes: 0,
    };
    storeFileCache(emptyCache);
    return emptyCache.records;
  }

  const canTryIncremental = Boolean(
    cached
    && cached.stat.dev === stat.dev
    && cached.stat.ino === stat.ino
    && stat.size > cached.stat.size
    && stat.size >= cached.committedOffset
    && stat.mtimeMs >= cached.stat.mtimeMs,
  );

  let fd: number | null = null;
  try {
    fd = openSync(fp, 'r');
    const opened = fstatSync(fd);
    if (!opened.isFile()) {
      evictFileCache(fp);
      return [];
    }

    if (
      canTryIncremental
      && cached
      && opened.dev === cached.stat.dev
      && opened.ino === cached.stat.ino
      && opened.size > cached.stat.size
      && opened.size >= cached.committedOffset
      && matchesBoundary(fd, cached.committedOffset, cached.boundaryHead, cached.boundaryTail)
    ) {
      const appended: CachedTriggerLogRecord[] = [];
      const scanned = scanJsonlFromFd(fd, cached.committedOffset, {
        endOffset: opened.size,
        onLine: (line) => {
          const rec = parseCachedLine(line);
          if (rec) appended.push(rec);
        },
      });
      if (scanned) {
        const postStat = fstatSync(fd);
        if (postStat.size >= scanned.newOffset) {
          for (const rec of appended) cached.records.push(rec);
          cached.committedOffset = scanned.newOffset;
          cached.trailingRecord = scanned.pendingTail ? parseCachedLine(scanned.pendingTail) : undefined;
          if (!cached.boundaryHead || cached.boundaryHead.length < BOUNDARY_SAMPLE_BYTES) {
            cached.boundaryHead = readBoundaryHead(fd, cached.committedOffset);
          }
          cached.boundaryTail = readBoundaryTail(fd, cached.committedOffset);
          cached.stat = postStat.size === opened.size ? toFingerprint(postStat) : toFingerprint(opened);
          cached.estimatedBytes = cached.stat.size;
          if (cached.estimatedBytes <= MAX_CACHED_TOTAL_BYTES) {
            storeFileCache(cached);
          } else {
            evictFileCache(fp);
          }
          return cached.trailingRecord ? [...cached.records, cached.trailingRecord] : cached.records;
        }
      }
    }

    const records: CachedTriggerLogRecord[] = [];
    const scanned = scanJsonlFromFd(fd, 0, {
      endOffset: opened.size,
      onLine: (line) => {
        const rec = parseCachedLine(line);
        if (rec) records.push(rec);
      },
    });
    if (!scanned) {
      evictFileCache(fp);
      return [];
    }
    const postStat = fstatSync(fd);
    const trailingRecord = scanned.pendingTail ? parseCachedLine(scanned.pendingTail) : undefined;
    const rebuilt: TriggerLogFileCache = {
      fp,
      stat: postStat.size === opened.size ? toFingerprint(postStat) : toFingerprint(opened),
      committedOffset: scanned.newOffset,
      trailingRecord,
      boundaryHead: readBoundaryHead(fd, scanned.newOffset),
      boundaryTail: readBoundaryTail(fd, scanned.newOffset),
      records,
      estimatedBytes: opened.size,
    };
    if (opened.size <= MAX_CACHED_TOTAL_BYTES) {
      storeFileCache(rebuilt);
    } else {
      evictFileCache(fp);
    }
    return trailingRecord ? [...records, trailingRecord] : records;
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      evictFileCache(fp);
      knownSecureFiles.delete(fp);
      return [];
    }
    throw err;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function compileFilter(opts: TriggerLogListOptions): CompiledTriggerLogFilter {
  const queryLower = opts.query?.trim().toLowerCase();
  return {
    ...(opts.connectorId ? { connectorId: opts.connectorId } : {}),
    ...(opts.status ? { status: opts.status } : {}),
    ...(opts.errorCode ? { errorCode: opts.errorCode } : {}),
    ...(opts.method ? { methodUpper: opts.method.toUpperCase() } : {}),
    ...(opts.action ? { action: opts.action } : {}),
    ...(opts.since ? { minMs: sinceMs(opts.since) } : {}),
    ...(queryLower ? { queryLower } : {}),
  };
}

function matchesCompiledFilter(record: CachedTriggerLogRecord, filter: CompiledTriggerLogFilter): boolean {
  const { entry } = record;
  if (filter.connectorId && entry.connectorId !== filter.connectorId) return false;
  if (filter.status && entry.status !== filter.status) return false;
  if (filter.errorCode && entry.errorCode !== filter.errorCode) return false;
  if (filter.action && entry.action !== filter.action) return false;
  if (filter.methodUpper && entry.request?.method.toUpperCase() !== filter.methodUpper) return false;
  if (filter.minMs !== undefined) {
    if (!Number.isFinite(record.createdMs) || record.createdMs < filter.minMs) return false;
  }
  if (filter.queryLower && !getSearchTextLower(record).includes(filter.queryLower)) return false;
  return true;
}

function writeBufferAll(fd: number, buf: Buffer): void {
  let written = 0;
  while (written < buf.length) {
    const n = writeSync(fd, buf, written, buf.length - written);
    if (n <= 0) throw new Error('Short write to trigger log file');
    written += n;
  }
}

function rewriteAndRefreshCache(fp: string, kept: CachedTriggerLogRecord[]): void {
  let content = '';
  if (kept.length > 0) {
    const lines = new Array<string>(kept.length);
    for (let i = 0; i < kept.length; i++) {
      lines[i] = getCanonicalLine(kept[i]);
    }
    content = lines.join('\n') + '\n';
  }
  mkdirSync(dirname(fp), { recursive: true });
  atomicWriteFileSync(fp, content, { mode: 0o600, followTargetSymlink: false });

  try {
    const afterStat = statSync(fp);
    rememberSecureFile(fp, afterStat);
    const contentBuf = content.length > 0 ? Buffer.from(content, 'utf-8') : Buffer.alloc(0);
    if (afterStat.size === contentBuf.length && afterStat.size <= MAX_CACHED_TOTAL_BYTES) {
      const boundaryHead = contentBuf.length > 0
        ? Buffer.from(contentBuf.subarray(0, Math.min(BOUNDARY_SAMPLE_BYTES, contentBuf.length)))
        : undefined;
      const boundaryTail = contentBuf.length > 0
        ? Buffer.from(contentBuf.subarray(Math.max(0, contentBuf.length - BOUNDARY_SAMPLE_BYTES)))
        : undefined;
      storeFileCache({
        fp,
        stat: toFingerprint(afterStat),
        committedOffset: afterStat.size,
        boundaryHead,
        boundaryTail,
        records: kept.slice(),
        estimatedBytes: afterStat.size,
      });
    } else {
      evictFileCache(fp);
    }
  } catch {
    evictFileCache(fp);
  }
}

export function appendTriggerLog(
  entry: Omit<TriggerLogEntry, 'createdAt'> & { createdAt?: string },
  dataDir: string = config.session.dataDir,
): TriggerLogEntry {
  const full: TriggerLogEntry = { ...entry, createdAt: entry.createdAt ?? new Date().toISOString() };
  const serialized = JSON.stringify(full);
  const lineBuf = Buffer.from(serialized + '\n', 'utf-8');
  const fp = logPath(dataDir);

  const known = knownSecureFiles.get(fp);
  let afterStat: Stats | undefined;

  if (known) {
    let fd: number | null = null;
    try {
      fd = openSync(fp, constants.O_WRONLY | constants.O_APPEND);
      writeBufferAll(fd, lineBuf);
      const st = fstatSync(fd);
      const needsTighten = st.dev !== known.dev
        || st.ino !== known.ino
        || (process.platform !== 'win32' && (st.mode & 0o777) !== 0o600);
      if (needsTighten) {
        chmodSync(fp, 0o600);
        afterStat = statSync(fp);
        rememberSecureFile(fp, afterStat);
      } else {
        afterStat = st;
      }
    } catch (err: any) {
      if (err?.code !== 'ENOENT') throw err;
      knownSecureFiles.delete(fp);
      evictFileCache(fp);
    } finally {
      if (fd !== null) closeSync(fd);
    }
  }

  if (!afterStat) {
    mkdirSync(dirname(fp), { recursive: true });
    appendFileSync(fp, lineBuf, { mode: 0o600 });
    chmodSync(fp, 0o600);
    afterStat = statSync(fp);
    rememberSecureFile(fp, afterStat);
  }

  const cached = fileCache.get(fp);
  if (
    cached
    && !cached.trailingRecord
    && cached.stat.dev === afterStat.dev
    && cached.stat.ino === afterStat.ino
    && afterStat.size === cached.committedOffset + lineBuf.length
  ) {
    if (afterStat.size <= MAX_CACHED_TOTAL_BYTES) {
      const normalizedEntry = normalizeJsonValue(full) as TriggerLogEntry;
      const record: CachedTriggerLogRecord = {
        entry: normalizedEntry,
        createdMs: Date.parse(normalizedEntry.createdAt),
        rawLine: serialized,
        canonical: true,
      };
      cached.records.push(record);
      cached.committedOffset = afterStat.size;
      cached.boundaryHead = advanceBoundaryHead(cached.boundaryHead, lineBuf);
      cached.boundaryTail = advanceBoundaryTail(cached.boundaryTail, lineBuf);
      cached.stat = toFingerprint(afterStat);
      cached.estimatedBytes = afterStat.size;
      storeFileCache(cached);
    } else {
      evictFileCache(fp);
    }
  }

  return full;
}

export function queryTriggerLogs(
  opts: TriggerLogListOptions = {},
  dataDir: string = config.session.dataDir,
): TriggerLogPage {
  const limit = normalizeLimit(opts.limit);
  const offset = normalizeOffset(opts.offset);
  const filter = compileFilter(opts);
  const records = loadCachedTriggerLogRecords(dataDir);
  const logs: TriggerLogEntry[] = [];
  let total = 0;

  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i];
    if (!matchesCompiledFilter(record, filter)) continue;
    if (total >= offset && logs.length < limit) {
      logs.push(record.entry);
    }
    total += 1;
  }

  return {
    logs,
    total,
    limit,
    offset,
    hasMore: offset + limit < total,
  };
}

export function listTriggerLogs(
  opts: TriggerLogListOptions = {},
  dataDir: string = config.session.dataDir,
): TriggerLogEntry[] {
  return queryTriggerLogs(opts, dataDir).logs;
}

export function summarizeTriggerLogOverview(
  opts: TriggerLogListOptions = {},
  dataDir: string = config.session.dataDir,
): TriggerLogOverview {
  const filter = compileFilter(opts);
  const records = loadCachedTriggerLogRecords(dataDir);
  const durations: number[] = [];
  let total = 0;
  let ok = 0;
  let durationSum = 0;
  let lastTriggeredAt: string | undefined;

  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!matchesCompiledFilter(record, filter)) continue;
    const { entry } = record;
    total += 1;
    if (entry.status === 'ok') ok += 1;
    lastTriggeredAt = entry.createdAt;
    const durationMs = entry.response?.durationMs;
    if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0) {
      durations.push(durationMs);
      durationSum += durationMs;
    }
  }

  const error = total - ok;
  let avgDurationMs: number | undefined;
  let p95DurationMs: number | undefined;
  if (durations.length > 0) {
    durations.sort((a, b) => a - b);
    const percentileIndex = Math.min(durations.length - 1, Math.ceil(durations.length * 0.95) - 1);
    avgDurationMs = Math.round(durationSum / durations.length);
    p95DurationMs = Math.round(durations[percentileIndex]);
  }

  return {
    total,
    ok,
    error,
    successRate: total ? Math.round((ok / total) * 10_000) / 100 : 0,
    ...(avgDurationMs !== undefined ? { avgDurationMs, p95DurationMs } : {}),
    ...(lastTriggeredAt !== undefined ? { lastTriggeredAt } : {}),
  };
}

export function summarizeTriggerLogs(
  opts: Pick<TriggerLogListOptions, 'connectorId' | 'since'> = {},
  dataDir: string = config.session.dataDir,
): TriggerLogStats[] {
  const filter = compileFilter(opts);
  const groups = new Map<string, TriggerLogStats>();
  const records = loadCachedTriggerLogRecords(dataDir);
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!matchesCompiledFilter(record, filter)) continue;
    const { entry } = record;
    const key = entry.connectorId ?? '';
    let stat = groups.get(key);
    if (!stat) {
      stat = {
        ...(entry.connectorId ? { connectorId: entry.connectorId } : {}),
        total: 0,
        ok: 0,
        error: 0,
        actions: {},
        errorCodes: {},
      };
      groups.set(key, stat);
    }
    stat.total += 1;
    stat[entry.status] += 1;
    stat.actions[entry.action] = (stat.actions[entry.action] ?? 0) + 1;
    stat.lastTriggeredAt = entry.createdAt;
    if (entry.status === 'ok') stat.lastOkAt = entry.createdAt;
    if (entry.status === 'error') {
      stat.lastErrorAt = entry.createdAt;
      stat.lastError = entry.error;
      if (entry.errorCode) {
        stat.lastErrorCode = entry.errorCode;
        stat.errorCodes[entry.errorCode] = (stat.errorCodes[entry.errorCode] ?? 0) + 1;
      }
    }
  }
  return [...groups.values()];
}

export function pruneTriggerLogs(
  opts: { retentionDays?: number; maxEntries?: number; now?: Date | string | number } = {},
  dataDir: string = config.session.dataDir,
): TriggerLogPruneResult {
  const records = loadCachedTriggerLogRecords(dataDir);
  const before = records.length;
  const retentionDays = opts.retentionDays === undefined ? undefined : normalizeLimit(opts.retentionDays, 1, 3650);
  const maxEntries = opts.maxEntries === undefined ? undefined : normalizeLimit(opts.maxEntries, before || 1, 1_000_000);
  const nowMs = opts.now instanceof Date ? opts.now.getTime()
    : typeof opts.now === 'string' ? Date.parse(opts.now)
    : typeof opts.now === 'number' ? opts.now
    : Date.now();
  const cutoffMs = retentionDays === undefined || !Number.isFinite(nowMs)
    ? undefined
    : nowMs - retentionDays * DAY_MS;

  let kept = cutoffMs === undefined
    ? records
    : records.filter(record => !Number.isFinite(record.createdMs) || record.createdMs >= cutoffMs);
  if (maxEntries !== undefined && kept.length > maxEntries) {
    kept = kept.slice(kept.length - maxEntries);
  }

  rewriteAndRefreshCache(logPath(dataDir), kept);
  return { before, after: kept.length, deleted: before - kept.length };
}

export function pruneTriggerLogsByConnectorRetention(
  retentionDaysByConnector: TriggerLogRetentionPolicy,
  opts: { defaultRetentionDays?: number; maxEntries?: number; now?: Date | string | number } = {},
  dataDir: string = config.session.dataDir,
): TriggerLogPruneResult {
  const fp = logPath(dataDir);
  if (activeRetentionPrunes.has(fp)) {
    return { before: 0, after: 0, deleted: 0 };
  }
  activeRetentionPrunes.add(fp);
  try {
    const records = loadCachedTriggerLogRecords(dataDir);
    const before = records.length;
    const nowMs = opts.now instanceof Date ? opts.now.getTime()
      : typeof opts.now === 'string' ? Date.parse(opts.now)
      : typeof opts.now === 'number' ? opts.now
      : Date.now();
    const defaultDays = normalizeLimit(opts.defaultRetentionDays ?? 14, 14, 3650);
    const maxEntries = normalizeLimit(opts.maxEntries ?? 100_000, 100_000, 1_000_000);

    let kept: CachedTriggerLogRecord[];
    if (!Number.isFinite(nowMs)) {
      kept = records;
    } else {
      const defaultCutoffMs = nowMs - defaultDays * DAY_MS;
      const cutoffByConnector = new Map<string, number>();
      for (const [connectorId, rawDays] of Object.entries(retentionDaysByConnector)) {
        const days = normalizeLimit(rawDays, defaultDays, 3650);
        cutoffByConnector.set(connectorId, nowMs - days * DAY_MS);
      }
      kept = records.filter(record => {
        if (!Number.isFinite(record.createdMs)) return true;
        const connectorId = record.entry.connectorId;
        const cutoffMs = connectorId !== undefined && cutoffByConnector.has(connectorId)
          ? cutoffByConnector.get(connectorId)!
          : defaultCutoffMs;
        return record.createdMs >= cutoffMs;
      });
    }

    if (kept.length > maxEntries) kept = kept.slice(kept.length - maxEntries);
    if (kept.length === before) return { before, after: before, deleted: 0 };

    rewriteAndRefreshCache(fp, kept);
    return { before, after: kept.length, deleted: before - kept.length };
  } finally {
    activeRetentionPrunes.delete(fp);
  }
}
