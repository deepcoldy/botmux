/**
 * Hardened filesystem store for EvalCase and EvalRunResult JSON records.
 *
 * Security invariants:
 * - Strict ID allowlist (`^[A-Za-z0-9._-]{1,128}$`, rejecting `.` and `..`).
 * - Rejects control characters, path traversal, and symlinks (`lstatSync`,
 *   `realpathSync`, `O_NOFOLLOW`, `nlink === 1`).
 * - Atomic writes via unique sibling temp file (`O_CREAT | O_EXCL | O_NOFOLLOW`)
 *   + `fsyncSync` + `renameSync`, ensuring concurrent writes to the same ID
 *   converge cleanly without torn reads or duplicates.
 * - Strips prototype-pollution keys (`__proto__`, `constructor`, `prototype`)
 *   on both parse and write.
 */

import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { EvalCase, EvalRunResult, EvalRunSummary } from './types.js';

export const SAFE_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_RECORD_BYTES = 4 * 1024 * 1024; // 4 MiB per JSON record
const NO_FOLLOW_FLAG = process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW ?? 0);
const NON_BLOCK_FLAG = process.platform === 'win32' ? 0 : (constants.O_NONBLOCK ?? 0);

function getErrnoCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

/** Validate an EvalCase or EvalRun identifier against the strict allowlist. */
export function assertSafeId(id: string, label = 'id'): string {
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    id === '.' ||
    id === '..' ||
    CONTROL_CHAR_RE.test(id) ||
    !SAFE_ID_PATTERN.test(id)
  ) {
    throw new Error(`Invalid ${label}: must match ${SAFE_ID_PATTERN.source}`);
  }
  return id;
}

function assertSafeDirInput(dirPath: string): string {
  if (typeof dirPath !== 'string' || dirPath.trim().length === 0 || CONTROL_CHAR_RE.test(dirPath)) {
    throw new Error('Invalid evalDir: must be a non-empty path without control characters');
  }
  return resolve(dirPath);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively clone a JSON-compatible value while removing prototype-pollution
 * keys (`__proto__`, `constructor`, `prototype`) using `Object.defineProperty`.
 */
export function sanitizeJsonValue<T>(value: T, depth = 0): T {
  if (depth > 64) {
    throw new Error('JSON nesting depth limit exceeded');
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item, depth + 1)) as unknown as T;
  }
  if (!isPlainRecord(value)) {
    // Convert plain-ish object safely by iterating own enumerable keys.
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      Object.defineProperty(out, key, {
        value: sanitizeJsonValue((value as Record<string, unknown>)[key], depth + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out as T;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    Object.defineProperty(out, key, {
      value: sanitizeJsonValue(value[key], depth + 1),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out as T;
}

function safeJsonParse(raw: string): unknown {
  const parsed: unknown = JSON.parse(raw, (key, value: unknown) =>
    FORBIDDEN_KEYS.has(key) ? undefined : value,
  );
  return sanitizeJsonValue(parsed);
}

function assertPathContained(realRoot: string, candidatePath: string): void {
  const rel = relative(realRoot, candidatePath);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Path escapes evalDir root: ${candidatePath}`);
  }
}

/**
 * Resolve `evalDir` and reject if its final component is a symlink or non-directory.
 * Ancestor OS symlinks (such as `/var` -> `/private/var` on macOS) are
 * canonicalized via `realpathSync` after verifying the leaf entry.
 */
function resolveEvalRoot(resolvedEvalDir: string, create: boolean): string | null {
  try {
    const st = lstatSync(resolvedEvalDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error('evalDir must be a real directory, not a symlink or file');
    }
    return realpathSync(resolvedEvalDir);
  } catch (err) {
    if (getErrnoCode(err) !== 'ENOENT') throw err;
    if (!create) return null;
  }

  mkdirSync(resolvedEvalDir, { recursive: true, mode: 0o700 });
  const st = lstatSync(resolvedEvalDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error('evalDir must be a real directory, not a symlink or file');
  }
  return realpathSync(resolvedEvalDir);
}

function resolveBucketDir(resolvedEvalDir: string, bucket: 'cases' | 'runs', create: boolean): string | null {
  const realRoot = resolveEvalRoot(resolvedEvalDir, create);
  if (!realRoot) return null;

  const bucketPath = resolve(realRoot, bucket);
  assertPathContained(realRoot, bucketPath);

  try {
    const st = lstatSync(bucketPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`evalDir/${bucket} must be a real directory, not a symlink or file`);
    }
  } catch (err) {
    if (getErrnoCode(err) !== 'ENOENT') throw err;
    if (!create) return null;
    mkdirSync(bucketPath, { mode: 0o700 });
  }

  const realBucket = realpathSync(bucketPath);
  if (realBucket !== join(realRoot, bucket)) {
    throw new Error(`evalDir/${bucket} resolved outside evalDir`);
  }
  return realBucket;
}

function readBoundedFd(fd: number, maxBytes: number): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  const buf = Buffer.allocUnsafe(64 * 1024);
  while (true) {
    const bytesRead = readSync(fd, buf, 0, buf.length, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) {
      throw new Error(`Record exceeds maximum size of ${maxBytes} bytes`);
    }
    chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
  }
  return Buffer.concat(chunks, total);
}

function readJsonRecordSync(realBucket: string, fileName: string): unknown | null {
  const targetPath = resolve(realBucket, fileName);
  assertPathContained(realBucket, targetPath);

  let fd: number;
  try {
    fd = openSync(targetPath, constants.O_RDONLY | NON_BLOCK_FLAG | NO_FOLLOW_FLAG);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw new Error(`Refusing to follow symlink: ${fileName}`);
    }
    throw err;
  }

  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Refusing to read non-regular file: ${fileName}`);
    }
    if (process.platform !== 'win32' && stat.nlink !== 1) {
      throw new Error(`Refusing to read hard-linked file: ${fileName}`);
    }
    if (stat.size > MAX_RECORD_BYTES) {
      throw new Error(`Record exceeds maximum size of ${MAX_RECORD_BYTES} bytes`);
    }
    const entry = lstatSync(targetPath);
    if (entry.isSymbolicLink() || entry.ino !== stat.ino || entry.dev !== stat.dev) {
      throw new Error(`File changed concurrently during read: ${fileName}`);
    }
    if (realpathSync(dirname(targetPath)) !== realBucket) {
      throw new Error(`File parent escaped evalDir: ${fileName}`);
    }
    if (process.platform === 'linux') {
      try {
        if (readlinkSync(`/proc/self/fd/${fd}`) !== join(realBucket, fileName)) {
          throw new Error(`File descriptor target mismatch: ${fileName}`);
        }
      } catch (err) {
        const code = getErrnoCode(err);
        if (code !== 'ENOENT' && code !== 'EACCES') throw err;
      }
    }
    const bytes = readBoundedFd(fd, MAX_RECORD_BYTES);
    return safeJsonParse(bytes.toString('utf8'));
  } finally {
    closeSync(fd);
  }
}

function writeJsonRecordAtomicSync(realBucket: string, fileName: string, value: unknown): void {
  const targetPath = resolve(realBucket, fileName);
  assertPathContained(realBucket, targetPath);

  // Refuse to overwrite or follow a pre-existing symlink, directory, or hard link.
  try {
    const existing = lstatSync(targetPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`Refusing to write to symlink or non-regular file: ${fileName}`);
    }
    if (process.platform !== 'win32' && existing.nlink !== 1) {
      throw new Error(`Refusing to write to hard-linked file: ${fileName}`);
    }
  } catch (err) {
    if (getErrnoCode(err) !== 'ENOENT') throw err;
  }

  const sanitized = sanitizeJsonValue(value);
  const payload = `${JSON.stringify(sanitized, null, 2)}\n`;
  if (Buffer.byteLength(payload, 'utf8') > MAX_RECORD_BYTES) {
    throw new Error(`Serialized record exceeds maximum size of ${MAX_RECORD_BYTES} bytes`);
  }

  const tmpName = `.${fileName}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = resolve(realBucket, tmpName);
  assertPathContained(realBucket, tmpPath);

  let fd: number | undefined;
  try {
    fd = openSync(
      tmpPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW_FLAG,
      0o600,
    );
    writeFileSync(fd, payload, 'utf8');
    if (process.platform !== 'win32') {
      fchmodSync(fd, 0o600);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;

    if (realpathSync(realBucket) !== realBucket) {
      throw new Error('evalDir bucket changed during write');
    }
    renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
    try { unlinkSync(tmpPath); } catch { /* best effort */ }
    throw err;
  }
}

function isValidEvalCaseShape(value: unknown, expectedId: string): value is EvalCase {
  if (!isPlainRecord(value)) return false;
  return (
    value.caseId === expectedId &&
    value.schemaVersion === 1 &&
    typeof value.createdAt === 'string' &&
    typeof value.sourceTraceId === 'string' &&
    (value.mode === 'oncall' || value.mode === 'general' || value.mode === 'unknown') &&
    typeof value.title === 'string' &&
    Array.isArray(value.expectedCheckpoints)
  );
}

function isValidEvalRunShape(value: unknown, expectedId: string): value is EvalRunResult {
  if (!isPlainRecord(value)) return false;
  return (
    value.runId === expectedId &&
    typeof value.createdAt === 'string' &&
    typeof value.baselineLabel === 'string' &&
    typeof value.candidateLabel === 'string' &&
    typeof value.caseCount === 'number' &&
    (value.gate === 'pass' || value.gate === 'fail' || value.gate === 'insufficient_data') &&
    Array.isArray(value.gateReasons) &&
    Array.isArray(value.comparisons) &&
    isPlainRecord(value.baseline) &&
    isPlainRecord(value.candidate) &&
    isPlainRecord(value.thresholds)
  );
}

function toRunSummary(run: EvalRunResult): EvalRunSummary {
  const summary: EvalRunSummary = {
    runId: run.runId,
    createdAt: run.createdAt,
    baselineLabel: run.baselineLabel,
    candidateLabel: run.candidateLabel,
    caseCount: run.caseCount,
    gate: run.gate,
    gateReasons: run.gateReasons,
    baseline: run.baseline,
    candidate: run.candidate,
    improved: run.improved,
    unchanged: run.unchanged,
    regressed: run.regressed,
  };
  if (run.wikiId !== undefined) {
    summary.wikiId = run.wikiId;
  }
  if (typeof run.skillsCompared === 'boolean') {
    summary.skillsCompared = run.skillsCompared;
  }
  return summary;
}

export interface EvalStore {
  listCases(): EvalCase[];
  getCase(caseId: string): EvalCase | null;
  saveCase(evalCase: EvalCase): void;
  deleteCase(caseId: string): boolean;
  listRuns(): EvalRunSummary[];
  getRun(runId: string): EvalRunResult | null;
  saveRun(run: EvalRunResult): void;
}

/** Create a file-backed atomic store rooted at `evalDir`. */
export function createEvalStore(evalDir: string): EvalStore {
  const resolvedEvalDir = assertSafeDirInput(evalDir);

  return {
    listCases(): EvalCase[] {
      const bucket = resolveBucketDir(resolvedEvalDir, 'cases', false);
      if (!bucket) return [];
      const entries = readdirSync(bucket, { withFileTypes: true });
      const items: EvalCase[] = [];
      for (const entry of entries) {
        if (entry.name.startsWith('.') || !entry.name.endsWith('.json')) continue;
        if (entry.isSymbolicLink() || !entry.isFile()) continue;
        const id = entry.name.slice(0, -5);
        if (!SAFE_ID_PATTERN.test(id) || id === '.' || id === '..') continue;
        try {
          const parsed = readJsonRecordSync(bucket, entry.name);
          if (parsed !== null && isValidEvalCaseShape(parsed, id)) {
            items.push(parsed);
          }
        } catch {
          // Skip unreadable, symlinked, or corrupted sibling files during listing.
        }
      }
      items.sort((a, b) => {
        const cmp = b.createdAt.localeCompare(a.createdAt);
        return cmp !== 0 ? cmp : a.caseId.localeCompare(b.caseId);
      });
      return items;
    },

    getCase(caseId: string): EvalCase | null {
      const safeId = assertSafeId(caseId, 'caseId');
      const bucket = resolveBucketDir(resolvedEvalDir, 'cases', false);
      if (!bucket) return null;
      const parsed = readJsonRecordSync(bucket, `${safeId}.json`);
      if (parsed === null) return null;
      if (!isValidEvalCaseShape(parsed, safeId)) {
        throw new Error(`Invalid EvalCase record: ${safeId}`);
      }
      return parsed;
    },

    saveCase(evalCase: EvalCase): void {
      if (!evalCase || typeof evalCase !== 'object') {
        throw new Error('evalCase must be an object');
      }
      const safeId = assertSafeId(evalCase.caseId, 'caseId');
      const bucket = resolveBucketDir(resolvedEvalDir, 'cases', true)!;
      writeJsonRecordAtomicSync(bucket, `${safeId}.json`, evalCase);
    },

    deleteCase(caseId: string): boolean {
      const safeId = assertSafeId(caseId, 'caseId');
      const bucket = resolveBucketDir(resolvedEvalDir, 'cases', false);
      if (!bucket) return false;
      const fileName = `${safeId}.json`;
      const targetPath = resolve(bucket, fileName);
      assertPathContained(bucket, targetPath);

      try {
        const st = lstatSync(targetPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error(`Refusing to delete symlink or non-regular file: ${fileName}`);
        }
        unlinkSync(targetPath);
        return true;
      } catch (err) {
        if (getErrnoCode(err) === 'ENOENT') return false;
        throw err;
      }
    },

    listRuns(): EvalRunSummary[] {
      const bucket = resolveBucketDir(resolvedEvalDir, 'runs', false);
      if (!bucket) return [];
      const entries = readdirSync(bucket, { withFileTypes: true });
      const items: EvalRunSummary[] = [];
      for (const entry of entries) {
        if (entry.name.startsWith('.') || !entry.name.endsWith('.json')) continue;
        if (entry.isSymbolicLink() || !entry.isFile()) continue;
        const id = entry.name.slice(0, -5);
        if (!SAFE_ID_PATTERN.test(id) || id === '.' || id === '..') continue;
        try {
          const parsed = readJsonRecordSync(bucket, entry.name);
          if (parsed !== null && isValidEvalRunShape(parsed, id)) {
            items.push(toRunSummary(parsed));
          }
        } catch {
          // Skip unreadable, symlinked, or corrupted sibling files during listing.
        }
      }
      items.sort((a, b) => {
        const cmp = b.createdAt.localeCompare(a.createdAt);
        return cmp !== 0 ? cmp : a.runId.localeCompare(b.runId);
      });
      return items;
    },

    getRun(runId: string): EvalRunResult | null {
      const safeId = assertSafeId(runId, 'runId');
      const bucket = resolveBucketDir(resolvedEvalDir, 'runs', false);
      if (!bucket) return null;
      const parsed = readJsonRecordSync(bucket, `${safeId}.json`);
      if (parsed === null) return null;
      if (!isValidEvalRunShape(parsed, safeId)) {
        throw new Error(`Invalid EvalRunResult record: ${safeId}`);
      }
      return parsed;
    },

    saveRun(run: EvalRunResult): void {
      if (!run || typeof run !== 'object') {
        throw new Error('run must be an object');
      }
      const safeId = assertSafeId(run.runId, 'runId');
      const bucket = resolveBucketDir(resolvedEvalDir, 'runs', true)!;
      writeJsonRecordAtomicSync(bucket, `${safeId}.json`, run);
    },
  };
}
