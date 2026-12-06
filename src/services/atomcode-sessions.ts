import { closeSync, constants, fstatSync, lstatSync, openSync, promises as fs, readdirSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { ResumableSession } from '../adapters/cli/types.js';
import { atomcodeDataDir } from './atomcode-models.js';
import { isBotmuxInjectedPrompt } from './resumable-session-discovery.js';
import { isBotmuxGoalObjective } from '../workflows/v3/contract.js';
import { stripBotmuxDisplayBlocks } from '../utils/prompt-display-strip.js';

/** Matches AtomCode's native `META_VERSION` breaking-schema ceiling. */
const MAX_ATOMCODE_META_VERSION = 1;
/** Matches AtomCode 5.2.9's supported `.events` header schema version ceiling. */
const MAX_ATOMCODE_EVENTS_VERSION = 15;
/** Matches AtomCode's native `MAX_META_BYTES` persistence ceiling for `<id>.index`. */
const MAX_ATOMCODE_INDEX_BYTES = 4 * 1024 * 1024;
/** Bounded first-line read ceiling for synchronous `.events` header verification. */
const MAX_ATOMCODE_EVENTS_HEADER_BYTES = 512 * 1024;
/** Bounded prefix scan ceiling for `.events` origin & first-prompt discovery. */
const MAX_ATOMCODE_EVENTS_SCAN_BYTES = 4 * 1024 * 1024;
const MAX_ATOMCODE_EVENTS_SCAN_LINES = 5_000;
const MIN_READ_CHUNK_BYTES = 4 * 1024;
const TITLE_MAX = 80;
const NATIVE_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function isMissingFsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function normalizePath(value: string): string {
  const normalized = process.platform === 'win32' ? value.replace(/\\/g, '/') : value;
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

function truncateTitle(text: string): string {
  const norm = text.replace(/[\x00-\x1f\x7f\s]+/g, ' ').trim();
  if (!norm) return '';
  // Slice by Unicode code point: a UTF-16 unit slice can split a surrogate pair
  // (e.g. an emoji at the boundary) and leave a lone surrogate in the card title.
  const chars = Array.from(norm);
  return chars.length > TITLE_MAX ? `${chars.slice(0, TITLE_MAX - 1).join('')}…` : norm;
}

/** Normalize a direct `/adopt <id>` target — the strict `acp-<nativeId>` wire
 *  id or the bare native id printed by `atomcode resume` — to the on-disk native
 *  id. Returns null for anything that is not a valid session id (the caller then
 *  falls back to the capped list / not-found path). */
function normalizeAdoptTargetId(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return parseAtomcodeWireSessionId(trimmed) ?? (NATIVE_SESSION_ID_RE.test(trimmed) ? trimmed : null);
}

function isValidBucketName(name: string): boolean {
  return name !== '.' && name !== '..' && name !== 'harness' && !/[\\/\0]/.test(name);
}

/** True when Tier-1 host-side resume preflight must be skipped because an ACP
 *  session runs in `scratch` mode (its native transcript lives inside the COW
 *  overlay mounted later in spawnCli, not the real host CLI home). Applies to
 *  both AtomCode and Qoder; probing the lower host tree can falsely demote a
 *  valid overlay-only conversation to fresh. */
export function shouldSkipScratchResumeProbe(
  cliId: string | undefined,
  scratchRequested: boolean,
): boolean {
  return scratchRequested && (cliId === 'atomcode' || cliId === 'qodercli');
}

/** Strict validator for AtomCode ACP wire session IDs (`acp-<nativeId>`).
 *  AtomCode 5.2.9 `session/resume` requires the exact `acp-` prefix with no
 *  surrounding whitespace and rejects bare native IDs as `unknown session`. */
export function parseAtomcodeWireSessionId(raw: string | undefined): string | null {
  if (typeof raw !== 'string' || !raw.startsWith('acp-')) return null;
  const nativeId = raw.slice(4);
  return NATIVE_SESSION_ID_RE.test(nativeId) ? nativeId : null;
}

function expandTilde(dirPath: string, env?: NodeJS.ProcessEnv): string {
  const home = env?.HOME?.trim() || homedir();
  if (dirPath === '~') return home;
  if (dirPath.startsWith('~/')) return join(home, dirPath.slice(2));
  return dirPath;
}

function canonicalDirVariants(dirPath: string, env?: NodeJS.ProcessEnv): Set<string> {
  const out = new Set<string>();
  const trimmed = dirPath.trim();
  if (!trimmed) return out;
  const resolved = resolve(expandTilde(trimmed, env));
  out.add(normalizePath(resolved));
  try {
    out.add(normalizePath(realpathSync(resolved)));
  } catch { /* unresolvable / not yet present */ }
  return out;
}

/** Compare two working directories using AtomCode's canonicalization semantics:
 *  `~` expansion, trailing slashes, and symlink aliases to the same directory
 *  match, while distinct directories fail (AtomCode ACP rejects cwd mismatches
 *  with -32602). */
export function atomcodeWorkingDirsMatch(
  recorded: string,
  requested: string,
  env?: NodeJS.ProcessEnv,
): boolean {
  const a = canonicalDirVariants(recorded, env);
  const b = canonicalDirVariants(requested, env);
  if (a.size === 0 || b.size === 0) return false;
  for (const candidate of a) {
    if (b.has(candidate)) return true;
  }
  return false;
}

type ReadIndexSyncResult =
  | { kind: 'ok'; data: Record<string, unknown> }
  | { kind: 'invalid' }
  | { kind: 'inconclusive' };

function isRealDirectorySync(path: string): 'dir' | 'missing' | 'symlink' | 'not_dir' | 'error' {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return 'symlink';
    return st.isDirectory() ? 'dir' : 'not_dir';
  } catch (err) {
    return isMissingFsError(err) ? 'missing' : 'error';
  }
}

function parseAtomcodeIndexRecord(
  raw: string,
  expectedNativeId: string,
): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.id !== expectedNativeId) return null;
  if (parsed.v !== undefined && (!isNonNegativeInt(parsed.v) || parsed.v > MAX_ATOMCODE_META_VERSION)) {
    return null;
  }
  if (typeof parsed.working_dir !== 'string') return null;
  return parsed;
}

function resumableWorkingDir(parsed: Record<string, unknown>): string | null {
  if (typeof parsed.working_dir !== 'string') return null;
  const wd = parsed.working_dir.trim();
  return wd && isAbsolute(wd) ? wd : null;
}

function readAtomcodeIndexSync(indexPath: string, expectedNativeId: string): ReadIndexSyncResult {
  let fd: number | undefined;
  try {
    const bucketDir = dirname(indexPath);
    const sessionsDir = dirname(bucketDir);
    const sessionsKind = isRealDirectorySync(sessionsDir);
    const bucketKind = isRealDirectorySync(bucketDir);
    if (sessionsKind === 'error' || bucketKind === 'error') return { kind: 'inconclusive' };
    if (sessionsKind !== 'dir' || bucketKind !== 'dir') return { kind: 'invalid' };
    fd = openSync(
      indexPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_ATOMCODE_INDEX_BYTES) {
      return { kind: 'invalid' };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(Math.max(stat.size, MIN_READ_CHUNK_BYTES), 64 * 1024));
    while (true) {
      const read = readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      total += read;
      if (total > MAX_ATOMCODE_INDEX_BYTES) return { kind: 'invalid' };
      chunks.push(Buffer.from(buf.subarray(0, read)));
    }
    if (total <= 0) return { kind: 'invalid' };
    const parsed = parseAtomcodeIndexRecord(Buffer.concat(chunks, total).toString('utf8'), expectedNativeId);
    return parsed ? { kind: 'ok', data: parsed } : { kind: 'invalid' };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return { kind: 'invalid' };
    return { kind: 'inconclusive' };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

/** Validate AtomCode `.events` line-1 header against AtomCode 5.2.9's parser:
 *  requires object `header`, numeric `version <= 15`, non-empty string `id`,
 *  and non-negative integer `created_at` (without rejecting forked sessions
 *  whose `header.id` differs from filename). */
function isValidEventsHeaderRecord(rec: unknown): boolean {
  if (!isRecord(rec) || !isRecord(rec.header)) return false;
  if (!isNonNegativeInt(rec.header.version) || rec.header.version > MAX_ATOMCODE_EVENTS_VERSION) {
    return false;
  }
  if (typeof rec.header.id !== 'string' || rec.header.id.length === 0) {
    return false;
  }
  if (!isNonNegativeInt(rec.header.created_at)) {
    return false;
  }
  return true;
}

function parseEventsHeaderLine(rawLine: string): boolean {
  // Trim only ASCII JSON whitespace (never JS `.trim()`, which strips U+FEFF BOM);
  // AtomCode 5.2.9's serde JSON parser rejects both leading BOM and ` \uFEFF{...}`.
  const trimmed = rawLine.replace(/^[ \t\r]+|[ \t\r]+$/g, '');
  if (!trimmed || trimmed.charCodeAt(0) === 0xfeff) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return false;
  }
  return isValidEventsHeaderRecord(parsed);
}

/** Verify synchronously that `<nativeId>.events` is a non-empty regular file
 *  whose newline-terminated first NDJSON line contains a valid AtomCode `header`
 *  object without a leading UTF-8 BOM (matching AtomCode 5.2.9 empirically). */
function checkAtomcodeEventsHeaderSync(eventsPath: string): 'valid' | 'invalid' | 'inconclusive' {
  let fd: number | undefined;
  try {
    const bucketDir = dirname(eventsPath);
    const sessionsDir = dirname(bucketDir);
    const sessionsKind = isRealDirectorySync(sessionsDir);
    const bucketKind = isRealDirectorySync(bucketDir);
    if (sessionsKind === 'error' || bucketKind === 'error') return 'inconclusive';
    if (sessionsKind !== 'dir' || bucketKind !== 'dir') return 'invalid';
    fd = openSync(
      eventsPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0) return 'invalid';

    const chunks: Buffer[] = [];
    let total = 0;
    let foundNewline = false;
    const buf = Buffer.allocUnsafe(Math.min(Math.max(stat.size, MIN_READ_CHUNK_BYTES), 16 * 1024));
    while (total < MAX_ATOMCODE_EVENTS_HEADER_BYTES) {
      const remaining = MAX_ATOMCODE_EVENTS_HEADER_BYTES - total;
      const toRead = Math.min(buf.length, remaining);
      const read = readSync(fd, buf, 0, toRead, null);
      if (read <= 0) break;
      const slice = buf.subarray(0, read);
      const nl = slice.indexOf(0x0a);
      if (nl !== -1) {
        if (nl > 0) chunks.push(Buffer.from(slice.subarray(0, nl)));
        total += nl;
        foundNewline = true;
        break;
      }
      chunks.push(Buffer.from(slice));
      total += read;
    }

    if (!foundNewline) {
      // Header line reached bounded probe budget without newline: stay conservative.
      // Otherwise EOF without '\n' on line 1 is rejected by AtomCode 5.2.9 (`no header`).
      return total >= MAX_ATOMCODE_EVENTS_HEADER_BYTES ? 'inconclusive' : 'invalid';
    }
    const rawLine = Buffer.concat(chunks, total).toString('utf8');
    return parseEventsHeaderLine(rawLine) ? 'valid' : 'invalid';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return 'invalid';
    return 'inconclusive';
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

/** Synchronous, conservative Tier-1 preflight check for `CliAdapter.checkResumeTargetExists`.
 *  Returns:
 *   - `true`: a single unambiguous `<bucket>/<nativeId>.index` + valid
 *     `<bucket>/<nativeId>.events` header exist for `cliSessionId` and match
 *     `workingDir` (when supplied).
 *   - `false`: session is provably unresumable by `atomcode acp` `session/resume`
 *     (invalid/bare ID, missing/corrupt `.index` or `.events`, ambiguous duplicate
 *     across >= 2 buckets, or `working_dir` mismatch).
 *   - `undefined`: inconclusive due to permission/IO error, symlinked `sessions/`
 *     root, or oversized header line (defers to the worker's Tier-2 guard). */
export function atomcodeResumeTargetExists(opts: {
  cliSessionId?: string;
  workingDir?: string;
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
}): boolean | undefined {
  const nativeId = parseAtomcodeWireSessionId(opts.cliSessionId);
  if (!nativeId) return false;

  const effectiveEnv = opts.env ?? process.env;
  const effectiveDataDir = opts.dataDir?.trim()
    ? resolve(expandTilde(opts.dataDir.trim(), effectiveEnv))
    : atomcodeDataDir(effectiveEnv);
  const sessionsRoot = join(effectiveDataDir, 'sessions');

  const rootKind = isRealDirectorySync(sessionsRoot);
  if (rootKind === 'missing' || rootKind === 'not_dir') return false;
  if (rootKind === 'symlink' || rootKind === 'error') return undefined;

  let entries;
  try {
    entries = readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return undefined;
  }

  const indexFilename = `${nativeId}.index`;
  const eventsFilename = `${nativeId}.events`;
  const requestedCwd = opts.workingDir?.trim() || undefined;
  let sawInconclusive = false;
  const validIndexes: Array<{ bucketDir: string; workingDir: string }> = [];

  for (const entry of entries) {
    // Dirent.isDirectory() returns false for symlinks, blocking bucket escapes.
    if (!entry.isDirectory() || !isValidBucketName(entry.name)) continue;
    const bucketDir = join(sessionsRoot, entry.name);
    const indexPath = join(bucketDir, indexFilename);

    try {
      const st = lstatSync(indexPath);
      if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_ATOMCODE_INDEX_BYTES) {
        continue;
      }
    } catch (err) {
      if (!isMissingFsError(err)) sawInconclusive = true;
      continue;
    }

    const indexRes = readAtomcodeIndexSync(indexPath, nativeId);
    if (indexRes.kind === 'inconclusive') {
      sawInconclusive = true;
      continue;
    }
    if (indexRes.kind !== 'ok') continue;

    validIndexes.push({
      bucketDir,
      workingDir: (indexRes.data.working_dir as string).trim(),
    });
    // AtomCode 5.2.9 rejects any session ID present as a valid `.index` in >= 2
    // project buckets with `-32603: session query "<id>" is ambiguous across N locations`.
    if (validIndexes.length >= 2) return false;
  }

  if (validIndexes.length === 0) {
    return sawInconclusive ? undefined : false;
  }

  const target = validIndexes[0]!;
  if (!target.workingDir || !isAbsolute(target.workingDir)) {
    return false;
  }
  if (requestedCwd && !atomcodeWorkingDirsMatch(target.workingDir, requestedCwd, effectiveEnv)) {
    return false;
  }

  const eventsStatus = checkAtomcodeEventsHeaderSync(join(target.bucketDir, eventsFilename));
  if (eventsStatus === 'valid') {
    // A same-id index copy in another bucket was unreadable / IO-inconclusive, so
    // the ambiguity picture is incomplete. Defer to the worker's Tier-2 real
    // resume attempt (which either resumes the good copy or hits AtomCode's own
    // error and falls back) instead of returning a definitive `true`.
    return sawInconclusive ? undefined : true;
  }
  if (eventsStatus === 'inconclusive') return undefined;
  return false;
}

// ─── `/adopt` resumable-session discovery ────────────────────────────────────

interface RawIndexEntry {
  nativeId: string;
  wireId: string;
  bucketDir: string;
  indexPath: string;
  eventsPath: string;
  mtimeMs: number;
}

async function isRealDirectoryAsync(path: string): Promise<boolean> {
  try {
    const st = await fs.lstat(path);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

async function readRegularFileBoundedAsync(
  path: string,
  maxBytes: number,
): Promise<string | null> {
  let handle: fs.FileHandle | undefined;
  try {
    // Re-validate the path's directory components immediately before open on
    // EVERY read: a bucket directory swapped to a symlink after an earlier check
    // must not be trusted (O_NOFOLLOW only guards the final file component).
    const bucketDir = dirname(path);
    const sessionsDir = dirname(bucketDir);
    if (!(await isRealDirectoryAsync(sessionsDir)) || !(await isRealDirectoryAsync(bucketDir))) {
      return null;
    }
    handle = await fs.open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const st = await handle.stat();
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(Math.max(st.size, MIN_READ_CHUNK_BYTES), 64 * 1024));
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) return null;
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    return total > 0 ? Buffer.concat(chunks, total).toString('utf8') : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

type EventsAdoptInspection =
  | { kind: 'ok'; firstUserPrompt: string }
  | { kind: 'botmux' }
  | { kind: 'skip' };

/** Stream bounded NDJSON lines from `<nativeId>.events` via an `O_NOFOLLOW | O_NONBLOCK`
 *  descriptor. Validates newline-terminated line 1 `header` (rejecting UTF-8 BOM),
 *  checks the FIRST meaningful `user_message` for BotMux origin markers, and returns
 *  its cleaned text as the fallback title. */
async function inspectAtomcodeEventsForAdopt(
  eventsPath: string,
): Promise<EventsAdoptInspection> {
  let handle: fs.FileHandle | undefined;
  try {
    // Re-validate the directory components immediately before open on EVERY
    // events read, so a bucket swapped to a parent symlink after the index
    // read is rejected instead of escaping the sessions tree.
    const bucketDir = dirname(eventsPath);
    const sessionsDir = dirname(bucketDir);
    if (!(await isRealDirectoryAsync(sessionsDir)) || !(await isRealDirectoryAsync(bucketDir))) {
      return { kind: 'skip' };
    }
    handle = await fs.open(
      eventsPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const st = await handle.stat();
    if (!st.isFile() || st.size <= 0) return { kind: 'skip' };

    // Header + first user_message nearly always fit in the first 4 KB; start
    // small to avoid over-reading 64 KB on every `.events` file, and grow to
    // 64 KB only if the first chunk does not yield a verdict.
    let buf = Buffer.allocUnsafe(Math.min(st.size, MIN_READ_CHUNK_BYTES));
    let totalBytes = 0;
    let lineCount = 0;
    let reachedEof = false;
    let headerChecked = false;
    let lineParts: Buffer[] = [];
    let lineBytes = 0;

    const processLine = (rawLine: string, terminatedByNewline: boolean): EventsAdoptInspection | null => {
      lineCount += 1;
      if (!headerChecked) {
        headerChecked = true;
        // AtomCode 5.2.9 rejects an unterminated line-1 header or a leading BOM.
        if (!terminatedByNewline || !parseEventsHeaderLine(rawLine)) return { kind: 'skip' };
        return null;
      }
      const trimmed = rawLine.trim();
      if (!trimmed) return null;
      let parsed: unknown;
      try { parsed = JSON.parse(trimmed); } catch { return null; }
      if (!isRecord(parsed) || !isRecord(parsed.event)) return null;
      if (parsed.event.kind !== 'user_message' || typeof parsed.event.text !== 'string') return null;

      const rawText = parsed.event.text.trim();
      if (!rawText) return null;
      if (isBotmuxInjectedPrompt(rawText) || isBotmuxGoalObjective(rawText)) {
        return { kind: 'botmux' };
      }
      const cleaned = stripBotmuxDisplayBlocks(rawText).trim();
      if (!cleaned) return null;
      return { kind: 'ok', firstUserPrompt: cleaned };
    };

    while (totalBytes < MAX_ATOMCODE_EVENTS_SCAN_BYTES && lineCount < MAX_ATOMCODE_EVENTS_SCAN_LINES) {
      const remaining = MAX_ATOMCODE_EVENTS_SCAN_BYTES - totalBytes;
      const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, remaining), null);
      if (bytesRead <= 0) {
        reachedEof = true;
        break;
      }
      totalBytes += bytesRead;

      let offset = 0;
      while (offset < bytesRead && lineCount < MAX_ATOMCODE_EVENTS_SCAN_LINES) {
        const nl = buf.indexOf(0x0a, offset);
        if (nl === -1 || nl >= bytesRead) {
          const piece = Buffer.from(buf.subarray(offset, bytesRead));
          lineParts.push(piece);
          lineBytes += piece.length;
          break;
        }
        const piece = buf.subarray(offset, nl);
        if (piece.length > 0) {
          lineParts.push(Buffer.from(piece));
          lineBytes += piece.length;
        }
        const line = Buffer.concat(lineParts, lineBytes).toString('utf8');
        lineParts = [];
        lineBytes = 0;
        offset = nl + 1;

        const verdict = processLine(line, true);
        if (verdict) return verdict;
      }

      if (buf.length < 64 * 1024 && totalBytes !== st.size) {
        const nextSize = totalBytes < st.size
          ? Math.min(Math.max(st.size - totalBytes, MIN_READ_CHUNK_BYTES), 64 * 1024)
          : 64 * 1024;
        if (nextSize > buf.length) {
          buf = Buffer.allocUnsafe(nextSize);
        }
      }
    }

    // Handle a complete trailing non-header line without a final newline when EOF was reached.
    if (reachedEof && headerChecked && lineBytes > 0 && lineCount < MAX_ATOMCODE_EVENTS_SCAN_LINES) {
      const verdict = processLine(Buffer.concat(lineParts, lineBytes).toString('utf8'), false);
      if (verdict) return verdict;
    }

    return { kind: 'skip' };
  } catch {
    return { kind: 'skip' };
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function directoryExists(dirPath: string): Promise<boolean> {
  try {
    return (await fs.stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

function resolveActivityMs(parsed: Record<string, unknown>, fallbackMtimeMs: number): number {
  for (const field of [parsed.updated_at, parsed.created_at]) {
    if (typeof field === 'number' && Number.isFinite(field) && field > 0) {
      return Math.round(field);
    }
  }
  return Math.round(fallbackMtimeMs);
}

/** Discover standalone AtomCode sessions on disk for `/adopt` resume-import.
 *  Pure filesystem (no subprocess), most-recent first, capped to `limit`.
 *  Stats `.index` files first so file reads stay bounded to the most-recent
 *  candidates (keeping Lark's 3s callback budget safe on large hosts). Excludes
 *  botmux-managed IDs (both `acp-<id>` and bare `<id>`) BEFORE reading `.index`
 *  or `.events`, drops ambiguous multi-bucket duplicates, filters out
 *  botmux-origin prompts and empty/non-manual/missing-cwd sessions, and returns
 *  `acp-<nativeId>` wire IDs ready for `atomcode acp` `session/resume`. */
export async function discoverAtomcodeSessions(opts: {
  limit: number;
  exclude?: ReadonlySet<string>;
  env?: NodeJS.ProcessEnv;
  dataDir?: string;
  /** Exact direct `/adopt <id>` target (`acp-<nativeId>` wire id or bare native
   *  id). When set, the Phase-1 sweep only collects that id's `.index` across
   *  buckets, so the display `limit` cap cannot hide an older target; the usual
   *  ambiguity/origin/cwd/event validation still applies. An unparseable id
   *  yields `[]` instead of falling back to a full scan. An ambiguous argument
   *  that is both a valid wire id after one `acp-` strip and a valid literal
   *  native id (a bare native id itself starting with `acp-`) is tried
   *  wire-first; if that interpretation completes validation without a
   *  session (a missing index OR a present but corrupt/ambiguous/filtered
   *  index), the whole argument is retried as the literal bare native id. */
  targetId?: string;
}): Promise<ResumableSession[]> {
  // All scan budgets, batch sizes and the final slice assume an integer cap.
  // A fractional `limit` (e.g. 20.000000000000004 from a probe) would make
  // the batch remainder a sub-integer and let `cursor` advance by tiny steps
  // without ever reaching the cap; production callers always pass an integer.
  const limit = Math.floor(opts.limit);
  if (!Number.isFinite(limit) || limit <= 0) return [];
  const rawTarget = opts.targetId;
  const primaryNative = rawTarget !== undefined ? normalizeAdoptTargetId(rawTarget) : null;
  if (rawTarget !== undefined && !primaryNative) return [];
  // Explicit target interpretations in priority order. Wire-first normalization
  // strips one "acp-" prefix; when the whole trimmed argument is itself a
  // distinct valid native id (a bare native that starts with "acp-", e.g.
  // native "acp-demo" -> wire "acp-acp-demo"), it is tried as a literal bare
  // id after the primary interpretation fails full validation.
  const targetCandidates: string[] = [];
  if (primaryNative) targetCandidates.push(primaryNative);
  const literalNative = rawTarget?.trim() ?? '';
  if (NATIVE_SESSION_ID_RE.test(literalNative) && literalNative !== primaryNative) {
    targetCandidates.push(literalNative);
  }
  // Exclude decisions are per interpretation: the wire form of native id X is
  // "acp-X" and its bare form is X. A bare "demo" exclusion must not block the
  // literal "acp-demo" interpretation (whose forms are "acp-acp-demo" and
  // "acp-demo").
  const isExcludedNative = (nativeId: string): boolean =>
    opts.exclude?.has(`acp-${nativeId}`) === true || opts.exclude?.has(nativeId) === true;
  // Zero-I/O fast path: every interpretation is excluded (the common exact-id
  // exclusion case asserted by the targeted discovery tests).
  if (targetCandidates.length > 0 && targetCandidates.every(isExcludedNative)) return [];

  const effectiveEnv = opts.env ?? process.env;
  const effectiveDataDir = opts.dataDir?.trim()
    ? resolve(expandTilde(opts.dataDir.trim(), effectiveEnv))
    : atomcodeDataDir(effectiveEnv);
  const sessionsRoot = join(effectiveDataDir, 'sessions');

  if (!(await isRealDirectoryAsync(sessionsRoot))) return [];

  let bucketDirents;
  try {
    bucketDirents = await fs.readdir(sessionsRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  // Phase 1: parallel stat-only sweep across buckets (zero JSON reads yet).
  const validBuckets = bucketDirents.filter(b => b.isDirectory() && isValidBucketName(b.name));

  type OrderedRawGroup = { entries: RawIndexEntry[]; maxMtimeMs: number; key: string };
  // Order unique native IDs by their newest `.index` mtime so Phase 2 inspects
  // only the freshest candidates.
  const orderRawGroups = (map: Map<string, RawIndexEntry[]>): OrderedRawGroup[] =>
    [...map.values()]
      .map(entries => {
        entries.sort((a, b) =>
          b.mtimeMs - a.mtimeMs
          || (a.indexPath < b.indexPath ? -1 : a.indexPath > b.indexPath ? 1 : 0));
        return { entries, maxMtimeMs: entries[0]!.mtimeMs, key: entries[0]!.indexPath };
      })
      .sort((a, b) =>
        b.maxMtimeMs - a.maxMtimeMs
        || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  // Direct-ID sweep for one native id: lstat `<bucket>/<nativeId>.index` in
  // every valid bucket (no per-bucket readdir), keeping the symlink/FIFO/size
  // guards and multi-bucket grouping. Exclude is decided by the caller per
  // interpretation.
  const sweepTargetNative = async (
    nativeId: string,
    map: Map<string, RawIndexEntry[]>,
  ): Promise<void> => {
    const targetWireId = `acp-${nativeId}`;
    const targetIndexName = `${nativeId}.index`;
    const targetEventsName = `${nativeId}.events`;
    await Promise.all(validBuckets.map(async (bucket) => {
      const bucketDir = join(sessionsRoot, bucket.name);
      const indexPath = join(bucketDir, targetIndexName);
      let indexStat;
      try {
        indexStat = await fs.lstat(indexPath);
      } catch {
        return;
      }
      if (indexStat.isSymbolicLink() || !indexStat.isFile() || indexStat.size <= 0 || indexStat.size > MAX_ATOMCODE_INDEX_BYTES) {
        return;
      }
      const entry: RawIndexEntry = {
        nativeId,
        wireId: targetWireId,
        bucketDir,
        indexPath,
        eventsPath: join(bucketDir, targetEventsName),
        mtimeMs: indexStat.mtimeMs,
      };
      const group = map.get(nativeId);
      if (group) group.push(entry);
      else map.set(nativeId, [entry]);
    }));
  };

  // Phase 2: bounded lazy inspection in ordered parallel batches. Keep a wide
  // cap on cheap `.index` metadata filters (so hundreds of subagent/empty
  // `.index` files never starve valid external sessions) and a tighter cap
  // specifically on `.events` stream reads. Processing batches strictly in
  // `orderedGroups` order preserves exact deterministic caps and results.
  // Bounded group concurrency. Each inspected group can hold multi-MB index
  // contents plus an events scan buffer, so peak RSS scales with this batch
  // size times the per-file read caps (a 12-way batch with near-cap files was
  // measured at ~+101 MiB peak RSS). 4-way still overlaps the many small
  // reads of a full store scan; the targeted single-id paths inspect one
  // group and are unaffected.
  const PHASE2_BATCH_SIZE = 4;
  // Neither the bucket real-directory verdict nor the working-dir existence
  // is memoized across candidates: file readers re-validate the sessions/bucket
  // components immediately before every open (parent-symlink swap guard),
  // and directoryExists(workingDir) runs per candidate so a cwd deleted
  // mid-scan filters every session pointing at it.

  const inspectCandidateGroup = async (
    entries: RawIndexEntry[],
  ): Promise<{ inspectedEvents: boolean; session: ResumableSession | null }> => {
    const parsedValid: Array<{ entry: RawIndexEntry; data: Record<string, unknown> }> = [];
    for (const entry of entries) {
      const raw = await readRegularFileBoundedAsync(entry.indexPath, MAX_ATOMCODE_INDEX_BYTES);
      if (!raw) continue;
      const parsed = parseAtomcodeIndexRecord(raw, entry.nativeId);
      if (!parsed) continue;
      parsedValid.push({ entry, data: parsed });
      // AtomCode 5.2.9 rejects any native ID with >= 2 deserializable `.index`
      // locations as ambiguous, so drop it unconditionally.
      if (parsedValid.length >= 2) break;
    }
    if (parsedValid.length !== 1) return { inspectedEvents: false, session: null };

    const { entry, data } = parsedValid[0]!;
    // Restrict /adopt to native interactive user sessions (skip subagent/scheduled/internal).
    if (data.owner !== undefined && data.owner !== 'native') return { inspectedEvents: false, session: null };
    if (data.origin !== undefined && data.origin !== 'manual') return { inspectedEvents: false, session: null };
    // Fast-skip empty sessions that never recorded any messages.
    if (data.message_count === 0) return { inspectedEvents: false, session: null };

    const workingDir = resumableWorkingDir(data);
    if (!workingDir) return { inspectedEvents: false, session: null };

    const eventsResult = await inspectAtomcodeEventsForAdopt(entry.eventsPath);
    if (eventsResult.kind !== 'ok') return { inspectedEvents: true, session: null };

    if (!(await directoryExists(workingDir))) return { inspectedEvents: true, session: null };

    const nativeTitle = (data.user_renamed === true || data.ai_named === true)
      && typeof data.name === 'string'
      ? truncateTitle(data.name)
      : '';
    const title = nativeTitle || truncateTitle(eventsResult.firstUserPrompt);
    if (!title) return { inspectedEvents: true, session: null };

    return {
      inspectedEvents: true,
      session: {
        cliSessionId: entry.wireId,
        cwd: workingDir,
        title,
        lastActivityAt: resolveActivityMs(data, entry.mtimeMs),
      },
    };
  };

  const inspectOrderedGroups = async (orderedGroups: OrderedRawGroup[]): Promise<ResumableSession[]> => {
    const targetPool = Math.max(limit * 3, 30);
    const maxIndexInspected = Math.max(limit * 50, 1_000);
    const maxEventsInspected = Math.max(limit * 10, 100);
    const collected: ResumableSession[] = [];
    let indexInspected = 0;
    let eventsInspected = 0;
    let cursor = 0;

    while (
      cursor < orderedGroups.length
      && collected.length < targetPool
      && indexInspected < maxIndexInspected
      && eventsInspected < maxEventsInspected
    ) {
      const remainingIndex = maxIndexInspected - indexInspected;
      const remainingEvents = maxEventsInspected - eventsInspected;
      const batchCount = Math.min(PHASE2_BATCH_SIZE, orderedGroups.length - cursor, remainingIndex, remainingEvents);
      const batch = orderedGroups.slice(cursor, cursor + batchCount);
      cursor += batchCount;

      const results = await Promise.all(batch.map(group => inspectCandidateGroup(group.entries)));
      for (const res of results) {
        indexInspected += 1;
        if (res.inspectedEvents) eventsInspected += 1;
        if (res.session) {
          collected.push(res.session);
          if (collected.length >= targetPool) break;
        }
        if (indexInspected >= maxIndexInspected || eventsInspected >= maxEventsInspected) break;
      }
    }

    return collected
      .sort((a, b) =>
        b.lastActivityAt - a.lastActivityAt
        || (a.cliSessionId < b.cliSessionId ? -1 : a.cliSessionId > b.cliSessionId ? 1 : 0))
      .slice(0, limit);
  };

  if (targetCandidates.length > 0) {
    // Targeted lookup: try interpretations in priority order. An interpretation
    // only yields to the next one after its FULL validation produces no
    // session (corrupt/ambiguous/filtered index, unreadable events, missing
    // cwd or title all count as a miss), so a bad primary `demo` index does
    // not hide a valid literal `acp-demo` session. The first interpretation
    // that returns a session wins, preserving wire-first priority.
    for (const nativeId of targetCandidates) {
      if (isExcludedNative(nativeId)) continue;
      const candidateMap = new Map<string, RawIndexEntry[]>();
      await sweepTargetNative(nativeId, candidateMap);
      const sessions = await inspectOrderedGroups(orderRawGroups(candidateMap));
      if (sessions.length > 0) return sessions;
    }
    return [];
  }

  // Full store scan (no explicit target): enumerate every bucket's `.index`.
  const rawByNativeId = new Map<string, RawIndexEntry[]>();
  await Promise.all(validBuckets.map(async (bucket) => {
    const bucketDir = join(sessionsRoot, bucket.name);
    let fileDirents;
    try {
      fileDirents = await fs.readdir(bucketDir, { withFileTypes: true });
    } catch {
      return;
    }

    await Promise.all(fileDirents.map(async (file) => {
      // Dirent.isFile() returns false for symlinks.
      if (!file.isFile() || !file.name.endsWith('.index')) return;
      const nativeId = file.name.slice(0, -'.index'.length);
      if (!NATIVE_SESSION_ID_RE.test(nativeId)) return;
      const wireId = `acp-${nativeId}`;
      if (opts.exclude?.has(wireId) || opts.exclude?.has(nativeId)) return;

      const indexPath = join(bucketDir, file.name);
      let indexStat;
      try {
        indexStat = await fs.lstat(indexPath);
      } catch {
        return;
      }
      if (indexStat.isSymbolicLink() || !indexStat.isFile() || indexStat.size <= 0 || indexStat.size > MAX_ATOMCODE_INDEX_BYTES) {
        return;
      }
      const entry: RawIndexEntry = {
        nativeId,
        wireId,
        bucketDir,
        indexPath,
        eventsPath: join(bucketDir, `${nativeId}.events`),
        mtimeMs: indexStat.mtimeMs,
      };
      const group = rawByNativeId.get(nativeId);
      if (group) group.push(entry);
      else rawByNativeId.set(nativeId, [entry]);
    }));
  }));

  return inspectOrderedGroups(orderRawGroups(rawByNativeId));
}
