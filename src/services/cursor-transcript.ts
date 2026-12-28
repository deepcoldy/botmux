/**
 * Reader for Cursor Agent's per-chat transcript JSONL.
 *
 * `cursor-agent` keeps each chat's authoritative store in a SQLite file
 *   ~/.cursor/chats/<projectHash>/<chatId>/store.db
 * and mirrors the conversation into an append-only JSONL transcript at
 *   ~/.cursor/projects/<projectSlug>/agent-transcripts/<chatId>/<chatId>.jsonl
 *
 * The bridge reads the JSONL (not the SQLite store) because it's plain text —
 * the same integration surface the Codex/CoCo bridges use. Each message line
 * is `{ role: 'user' | 'assistant', message: { content: [...] } }` where a
 * content block is either `{ type: 'text', text }` or `{ type: 'tool_use',
 * name, input }`. Tool *results* are not recorded.
 *
 * Message lines are append-only, but the file as a whole is NOT: at the end of
 * every turn cursor-agent appends a role-less status footer
 * (`{"type":"turn_ended","status":"success"|"error"|"aborted",...}`, 40-300
 * bytes), and the NEXT turn truncates that footer away and writes its new
 * lines starting at the footer's old byte position (the footer moves to the
 * new EOF). A byte-offset reader that consumed the footer would sit past the
 * truncation point, so every later turn's user line would start behind the
 * committed offset and be read only as an unparseable mid-line fragment.
 * Both the drain and the attach baseline therefore never commit past a
 * trailing footer, and do all offset arithmetic on raw bytes (see
 * scanCursorWindow) so a stale offset that lands inside a multi-byte
 * character cannot drift the frontier.
 *
 * Where Cursor sits between the two existing bridge transcript shapes:
 *   - Claude is a STREAMING event stream — one role:user event, then a run of
 *     role:assistant events whose text grows incrementally; a turn has no
 *     explicit terminator, so the bridge queue tracks the in-flight turn with
 *     a `collecting` pointer.
 *   - Codex is DISCRETE complete events — exactly one user_message and one
 *     assistant_final per turn, each carrying the full text, with a definite
 *     terminator (phase=final_answer).
 * Cursor is a hybrid: each JSONL line is a DISCRETE, complete event (verified
 * empirically — assistant lines are never growing prefixes of one another, so
 * there is no Claude-style snapshot replay risk), but a turn is composed of
 * MANY assistant lines (one per step). Crucially it still has a definite
 * terminator: every intermediate step pairs its narration with a `tool_use`
 * block, and the agent loop only stops when the model returns a message with
 * NO tool_use. So a `text`-only assistant line is the end-of-turn final reply:
 *   - role=user                          → the user's prompt
 *   - role=assistant, text & no tool_use → the model's final reply
 * Every line carrying a tool_use block is an intermediate step and is dropped.
 * This lets the reader distill Cursor's multi-event turn down to Codex's
 * two-event (user, assistant_final) shape, so it can reuse the proven
 * CodexBridgeQueue attribution as-is rather than a Claude-style streaming
 * accumulator.
 *
 * Consequences of that distillation (intentional):
 *   - Only the final wrap-up text is forwarded; the short per-step narrations
 *     ("Let me read…", "Now I'll check…") are deliberately not relayed to Lark.
 *   - An interrupted turn (process killed / Esc mid-tool, leaving no text-only
 *     line) emits NOTHING rather than a half-answer — the safe failure mode.
 *   - A turn whose first `turn_ended` footer reports `status: "error"` before
 *     any text-only line closes as a failed final carrying Cursor's error text.
 *     Other role-less records in the footer run carry no outcome.
 *
 * Cursor's JSONL carries no per-event timestamp, so the worker baselines this
 * transcript by byte offset at adopt time (history is behind the offset and
 * never re-ingested) and stamps live events with the drain wall-clock. That's
 * why every emitted event uses `Date.now()` for `timestampMs` — enough for the
 * shared CodexBridgeQueue's freshness gates given the offset baseline.
 *
 * Pure I/O. Attribution belongs in CodexBridgeQueue.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  codexTaskFailureCode,
  isCursorInputMarker,
  readCursorInputMarker,
  safeFailureSummary,
  type CodexBridgeEvent,
} from './codex-transcript.js';
import type { JsonlCursor } from './jsonl-cursor.js';
import {
  BRIDGE_NOTHING_TO_SEND_SENTINEL,
  BRIDGE_NO_REPLY_SENTINEL_LEGACY,
} from './bridge-fallback-gate.js';
import { listProcessOpenFiles } from '../utils/process-open-files.js';
import { CursorFooterRunTracker, isCursorStatusFooterObject as isStatusFooterObject } from './cursor-footer-run.js';


const CHAT_ID_RE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const EXACT_CHAT_ID_RE = new RegExp(`^${CHAT_ID_RE}$`, 'i');
const ALLOCATED_CHAT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CURSOR_OPENING_ROW_MAX_BYTES = 512 * 1024;
const CURSOR_STORE_DB_PATH_RE = new RegExp(`/\\.cursor/chats/[^/]+/(${CHAT_ID_RE})/store\\.db(-wal|-shm)?$`, 'i');
const CURSOR_TRANSCRIPT_PATH_RE = new RegExp(`/agent-transcripts/(${CHAT_ID_RE})/\\1\\.jsonl$`, 'i');
const SESSION_ID_LINE_RE = new RegExp(`^<session_id>(${CHAT_ID_RE})<\/session_id>$`, 'i');
const MARKER_HEAD_BYTES = 256 * 1024;
const SAFE_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);

/** Streaming chunk size for incremental transcript drains. */
export const CURSOR_DRAIN_CHUNK_BYTES = 64 * 1024;
/** Default upper bound on bytes scanned per drainCursorTranscript call. */
export const CURSOR_MAX_DRAIN_BYTES = 4 * 1024 * 1024;
/** Maximum byte length of a single JSONL line eligible for JSON parsing. */
export const CURSOR_MAX_LINE_BYTES = 2 * 1024 * 1024;
/** Maximum UTF-8 byte length exposed in CursorDrainResult.pendingTail. */
export const CURSOR_MAX_PENDING_TAIL_BYTES = 64 * 1024;
/** Maximum cached opening-user marker entries before LRU eviction. */
export const MARKER_HEAD_CACHE_MAX_ENTRIES = 512;

function isValidByteOffset(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function resolvePositiveLimit(override: number | undefined, fallback: number): number {
  return typeof override === 'number' && Number.isSafeInteger(override) && override > 0
    ? override
    : fallback;
}

function isWithinDirectory(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel);
}

/** Read up to `maxBytes` starting at `startOffset`, looping across short reads
 *  until either `maxBytes` have been read or the kernel reports EOF (0 bytes). */
export function readExactUpTo(
  fd: number,
  startOffset: number,
  maxBytes: number,
  readFn: typeof readSync = readSync,
): { data: Buffer; eof: boolean } {
  if (!isValidByteOffset(startOffset) || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    return { data: Buffer.alloc(0), eof: false };
  }
  const buf = Buffer.alloc(maxBytes);
  let total = 0;
  while (total < maxBytes) {
    const n = readFn(fd, buf, total, maxBytes - total, startOffset + total);
    if (n <= 0) {
      return { data: buf.subarray(0, total), eof: true };
    }
    total += n;
  }
  return { data: buf, eof: false };
}

/** Open `path` read-only without blocking (O_NONBLOCK) and without following a
 *  final-component symlink (O_NOFOLLOW), verifying via fstat on the opened fd
 *  that it is a regular file (and matches `identity` when pinned). Returns null
 *  (fd closed) for non-regular files (FIFO / directory / device) or identity
 *  mismatches; open errors (including ENOENT / ELOOP) propagate to callers. */
function openSafeRegularFile(
  path: string,
  identity?: CursorTranscriptIdentity,
): { fd: number; stat: Stats } | null {
  if (identity && identity.path !== path) return null;
  if (constants.O_NOFOLLOW === undefined) {
    if (lstatSync(path).isSymbolicLink()) {
      const err = new Error(`Refusing to follow symlink: ${path}`) as NodeJS.ErrnoException;
      err.code = 'ELOOP';
      throw err;
    }
  }
  const fd = openSync(path, SAFE_OPEN_FLAGS);
  let stat: Stats;
  try {
    stat = fstatSync(fd);
  } catch (err) {
    closeSync(fd);
    throw err;
  }
  if (!stat.isFile() || (identity && (stat.dev !== identity.device || stat.ino !== identity.inode))) {
    closeSync(fd);
    return null;
  }
  return { fd, stat };
}

/** Default `~/.cursor/projects` root. Overridable by callers (tests) so the
 *  scan doesn't depend on a real home directory. */
export function cursorProjectsRoot(): string {
  return join(homedir(), '.cursor', 'projects');
}

export interface CursorTranscriptIdentity {
  path: string;
  device: number;
  inode: number;
}

export interface CursorAllocatedTranscript extends CursorTranscriptIdentity {
  openingEnd: number;
}

export function confirmCursorAllocatedTranscript(input: {
  chatId: string;
  workingDir: string;
  openingInput: string;
  projectsRoot?: string;
}): CursorAllocatedTranscript | undefined {
  if (!ALLOCATED_CHAT_ID_RE.test(input.chatId)) return undefined;
  const expected = input.openingInput.replace(/\n{3,}/g, '\n\n').trim();
  if (!expected) return undefined;
  try {
    const slug = realpathSync(input.workingDir).replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '');
    const root = realpathSync(input.projectsRoot ?? cursorProjectsRoot());
    const path = join(root, slug, 'agent-transcripts', input.chatId, `${input.chatId}.jsonl`);
    if (!slug || realpathSync(path) !== path) return undefined;
    const opened = openSafeRegularFile(path);
    if (!opened) return undefined;
    const { fd, stat } = opened;
    try {
      const maxBytes = Math.min(stat.size, CURSOR_OPENING_ROW_MAX_BYTES);
      if (maxBytes === 0) return undefined;
      const { data } = readExactUpTo(fd, 0, maxBytes);
      const newline = data.indexOf(0x0a);
      if (newline < 0) return undefined;
      const first = eventFromLine(path, 0, parseJsonBytes(data.subarray(0, newline)), Date.now());
      if (first?.kind !== 'user' || first.text !== expected) return undefined;
      const current = lstatSync(path);
      if (current.dev === stat.dev && current.ino === stat.ino && realpathSync(path) === path) {
        return { path, device: stat.dev, inode: stat.ino, openingEnd: newline + 1 };
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Extract the chatId encoded in a Cursor store.db path of the shape
 *  `.../.cursor/chats/<projectHash>/<chatId>/store.db` (also matches the
 *  `-wal` / `-shm` sidecar files SQLite keeps open). The chatId is the same
 *  UUID used to name the agent-transcript JSONL, so it's the bridge between
 *  the open fd and the transcript file. Returns undefined for non-matching
 *  paths. */
export function cursorChatIdFromStoreDbPath(path: string): string | undefined {
  return CURSOR_STORE_DB_PATH_RE.exec(path)?.[1];
}

/** Find the chatId when a cursor-agent process holds exactly one chat store
 *  open. SQLite can hold the main file and its WAL and SHM sidecars at the
 *  same time. Multiple stores or no readable matching descriptor leave the
 *  current chat unknown.
 *
 *  Linux: `/proc/<pid>/fd/*` fast path. macOS / BSD: `lsof -p <pid> -Fn`
 *  fallback (same shape as codex-transcript.findCodexRolloutByPid). */
export function findCursorChatIdByPid(pid: number): string | undefined {
  const targets = listProcessOpenFiles(pid);
  if (!targets) return undefined;
  let observed: { chatId: string; store: string } | undefined;
  for (const target of targets) {
    const match = CURSOR_STORE_DB_PATH_RE.exec(target);
    if (!match) continue;
    const [, chatId, sidecar] = match;
    const store = sidecar ? target.slice(0, -sidecar.length) : target;
    if (observed && observed.store !== store) return undefined;
    observed ??= { chatId, store };
  }
  return observed?.chatId;
}

/** Locate the agent-transcript JSONL for a given chatId. The chatId is a
 *  globally-unique UUID, so a one-shot scan of the (small) projects root for
 *  `<slug>/agent-transcripts/<chatId>/<chatId>.jsonl` is unambiguous and
 *  avoids having to reproduce Cursor's opaque cwd→slug hashing. */
export function findCursorTranscriptByChatId(
  chatId: string,
  projectsRoot: string = cursorProjectsRoot(),
): string | undefined {
  if (!chatId || !EXACT_CHAT_ID_RE.test(chatId)) return undefined;
  let rootReal: string;
  try { rootReal = realpathSync(projectsRoot); } catch { return undefined; }
  let slugs: string[];
  try { slugs = readdirSync(projectsRoot); } catch { return undefined; }
  for (const slug of slugs) {
    const slugPath = join(projectsRoot, slug);
    const transcriptsDir = join(slugPath, 'agent-transcripts');
    const chatDir = join(transcriptsDir, chatId);
    try {
      const slugStat = lstatSync(slugPath);
      if (!slugStat.isDirectory() || slugStat.isSymbolicLink()) continue;
      const tdStat = lstatSync(transcriptsDir);
      if (!tdStat.isDirectory() || tdStat.isSymbolicLink()) continue;
      const cdStat = lstatSync(chatDir);
      if (!cdStat.isDirectory() || cdStat.isSymbolicLink()) continue;
    } catch {
      continue;
    }
    const candidate = join(chatDir, `${chatId}.jsonl`);
    try {
      const opened = openSafeRegularFile(candidate);
      if (!opened) continue;
      closeSync(opened.fd);
      if (!isWithinDirectory(rootReal, realpathSync(candidate))) continue;
      return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

/** Resolve the transcript path for an externally-running cursor-agent pid:
 *  pid → open store.db → chatId → agent-transcript JSONL. Returns both the
 *  path and the chatId so the caller can remember the chatId for a later
 *  retry if the JSONL isn't on disk yet. */
export function findCursorTranscriptByPid(
  pid: number,
  projectsRoot: string = cursorProjectsRoot(),
): { path: string; chatId: string } | undefined {
  const chatId = findCursorChatIdByPid(pid);
  if (!chatId) return undefined;
  const path = findCursorTranscriptByChatId(chatId, projectsRoot);
  return path ? { path, chatId } : undefined;
}

/** Chat id encoded in `.../agent-transcripts/<chatId>/<chatId>.jsonl`. */
export function cursorChatIdFromTranscriptPath(path: string): string | undefined {
  return CURSOR_TRANSCRIPT_PATH_RE.exec(path)?.[1];
}

/** Cursor's own project-directory slug rule (verified against the bundled
 *  cursor-agent workspace-paths normalization): every character outside
 *  `[a-zA-Z0-9]` becomes `-`, runs of `-` collapse to one, and leading/trailing
 *  `-` are trimmed; letter case is preserved. Applied to the real cwd so a
 *  symlinked workdir resolves to the same slug Cursor derives from getcwd.
 *  Dots, underscores, spaces and non-ASCII path segments all matter. */
export function cursorProjectSlug(cwd: string): string {
  let abs = resolve(cwd);
  try { abs = realpathSync(abs); } catch { /* the path may not exist yet */ }
  return abs.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
}

interface CursorOpeningUserIdentity {
  sessionId: string;
  spawnMarker: string;
}

interface CursorFileIdentity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface CursorOpeningUserRead {
  identity: CursorFileIdentity;
  opening: CursorOpeningUserIdentity | undefined;
}

interface MarkerHeadCacheEntry {
  identity: CursorFileIdentity;
  opening: CursorOpeningUserIdentity | undefined;
  readAtMs: number;
}

/** Only successful reads are cached. The identity comes from the OPENED file,
 * not a prior path stat, so replacement cannot inherit the old marker even when
 * size and mtime are preserved. Bounded LRU prevents unbounded growth in
 * long-lived processes. */
const markerHeadCache = new Map<string, MarkerHeadCacheEntry>();

function setMarkerHeadCacheEntry(path: string, entry: MarkerHeadCacheEntry): void {
  if (markerHeadCache.has(path)) {
    markerHeadCache.delete(path);
  } else if (markerHeadCache.size >= MARKER_HEAD_CACHE_MAX_ENTRIES) {
    const oldestKey = markerHeadCache.keys().next().value;
    if (oldestKey !== undefined) markerHeadCache.delete(oldestKey);
  }
  markerHeadCache.set(path, entry);
}

/** Evict a single cached transcript opening-marker entry (when `path` is
 *  provided) or clear the entire cache (when omitted). */
export function resetCursorTranscriptCache(path?: string): void {
  if (path === undefined) {
    markerHeadCache.clear();
  } else {
    markerHeadCache.delete(path);
  }
}

/** Inspect current marker-head cache size (test helper). */
export function __cursorTranscriptCacheSizeForTest(): number {
  return markerHeadCache.size;
}

/** Inspect whether a path is currently cached in markerHeadCache (test helper). */
export function __hasCursorTranscriptCacheEntryForTest(path: string): boolean {
  return markerHeadCache.has(path);
}

/** Some filesystems expose coarse ctime. Do not reuse a just-read entry inside
 * that timestamp tick: an immediate same-size rewrite must be observed. Normal
 * observer scans are seconds apart, so steady-state caching remains effective. */
const MARKER_CACHE_COARSE_STAT_GRACE_MS = 2_000;

function sameCursorFileIdentity(a: CursorFileIdentity, b: CursorFileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** Parse the FIRST user JSONL record, not arbitrary assistant/quoted text. The
 * stable session envelope and the per-spawn input marker must coexist there. */
function parseCursorOpeningUserIdentity(head: string): CursorOpeningUserIdentity | undefined {
  for (const rawLine of head.split('\n')) {
    if (!rawLine.trim()) continue;
    let record: any;
    try { record = JSON.parse(rawLine); } catch { continue; }
    if (record?.role !== 'user') continue;
    const text = joinTextBlocks(record.message?.content);
    let sessionId: string | undefined;
    for (const line of text.split(/\r?\n/)) {
      // Raw-PTY soft newlines can leave one Cursor-generated backslash on the
      // preceding envelope line. It is transport residue, not prompt content.
      const candidate = line.trim().replace(/\\$/, '');
      sessionId = SESSION_ID_LINE_RE.exec(candidate)?.[1]?.toLowerCase() ?? sessionId;
    }
    const spawnMarker = readCursorInputMarker(text);
    return sessionId && spawnMarker ? { sessionId, spawnMarker } : undefined;
  }
  return undefined;
}

function readCursorOpeningUserIdentity(path: string, boundaryReal?: string): CursorOpeningUserRead | undefined {
  let opened: { fd: number; stat: Stats } | null;
  try {
    opened = openSafeRegularFile(path);
  } catch {
    markerHeadCache.delete(path);
    return undefined;
  }
  if (!opened) {
    markerHeadCache.delete(path);
    return undefined;
  }
  const { fd, stat: st } = opened;
  try {
    if (boundaryReal !== undefined) {
      if (!isWithinDirectory(boundaryReal, realpathSync(path))) {
        markerHeadCache.delete(path);
        return undefined;
      }
    }
    const identity: CursorFileIdentity = {
      dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs,
    };
    const cached = markerHeadCache.get(path);
    if (cached && sameCursorFileIdentity(cached.identity, identity)
      && Date.now() - cached.readAtMs >= MARKER_CACHE_COARSE_STAT_GRACE_MS) {
      // Refresh LRU position on hit.
      markerHeadCache.delete(path);
      markerHeadCache.set(path, cached);
      return { identity, opening: cached.opening };
    }
    if (st.size === 0) {
      setMarkerHeadCacheEntry(path, { identity, opening: undefined, readAtMs: Date.now() });
      return { identity, opening: undefined };
    }
    const maxBytes = Math.min(st.size, MARKER_HEAD_BYTES);
    const { data } = readExactUpTo(fd, 0, maxBytes);
    const opening = parseCursorOpeningUserIdentity(data.toString('utf8'));
    setMarkerHeadCacheEntry(path, { identity, opening, readAtMs: Date.now() });
    return { identity, opening };
  } catch {
    markerHeadCache.delete(path);
    return undefined;
  } finally {
    try { closeSync(fd); } catch { /* already closed */ }
  }
}

export interface CursorSessionMarkerOptions {
  /** Full <botmux_routing>botmux_input_id marker embedded in THIS physical
   * spawn's opening prompt. Required: without it there is no safe discovery. */
  spawnMarker: string;
}

/** Locate this physical Cursor spawn's chat when the process fd table cannot
 * be read. The first user record must carry both this botmux session's stable
 * <session_id> and this spawn's unique input marker. More than one match is
 * ambiguous and fails closed. No wall-clock freshness heuristic is used. */
export function findCursorChatBySessionMarker(
  sessionId: string,
  cwd: string,
  projectsRoot: string = cursorProjectsRoot(),
  options: CursorSessionMarkerOptions,
): { chatId: string; path: string } | undefined {
  if (!EXACT_CHAT_ID_RE.test(sessionId)
    || !isCursorInputMarker(options?.spawnMarker)) return undefined;
  const slugDir = join(projectsRoot, cursorProjectSlug(cwd));
  const dir = join(slugDir, 'agent-transcripts');
  let dirReal: string;
  try {
    const slugStat = lstatSync(slugDir);
    if (!slugStat.isDirectory() || slugStat.isSymbolicLink()) return undefined;
    const dirStat = lstatSync(dir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return undefined;
    dirReal = realpathSync(dir);
  } catch {
    return undefined;
  }
  let names: string[];
  try { names = readdirSync(dir); } catch { return undefined; }
  const wanted = sessionId.toLowerCase();
  let found: { chatId: string; path: string } | undefined;
  for (const name of names) {
    if (!EXACT_CHAT_ID_RE.test(name)) continue;
    const chatDir = join(dir, name);
    const path = join(chatDir, `${name}.jsonl`);
    try {
      const chatDirStat = lstatSync(chatDir);
      if (!chatDirStat.isDirectory() || chatDirStat.isSymbolicLink()) {
        markerHeadCache.delete(path);
        continue;
      }
    } catch {
      markerHeadCache.delete(path);
      continue;
    }
    const opening = readCursorOpeningUserIdentity(path, dirReal)?.opening;
    if (opening?.sessionId !== wanted || opening.spawnMarker !== options.spawnMarker) continue;
    if (found) return undefined;
    found = { chatId: name, path };
  }
  return found;
}

export interface CursorDrainResult {
  events: CodexBridgeEvent[];
  /** Byte offset of the last fully-parsed line + its trailing \n — or the
   *  start of a trailing status footer, which is never committed past. The
   *  next drain should pass this back as fromOffset. */
  newOffset: number;
  /** A line written without its terminating \n yet — informational; only
   *  complete lines produce events. */
  pendingTail: string;
}

/** Concatenate the text of all `type:'text'` blocks. Cursor uses the same
 *  `{type:'text', text}` shape for both user prompts and assistant replies;
 *  `tool_use` (and any other) blocks are ignored — the bridge only forwards
 *  text. Tolerates a bare-string content for defensiveness. */
function joinTextBlocks(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === 'object' && (block as any).type === 'text') {
      const text = (block as any).text;
      if (typeof text === 'string') parts.push(text);
    }
  }
  return parts.join('\n');
}

/** True when an assistant content array contains at least one tool_use block,
 *  i.e. this is a mid-turn step rather than the final reply. */
function hasToolUse(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some(b => b && typeof b === 'object' && (b as any).type === 'tool_use');
}

const BRIDGE_SENTINEL_LINE_RE = new RegExp(
  `^(?:${BRIDGE_NOTHING_TO_SEND_SENTINEL}|${BRIDGE_NO_REPLY_SENTINEL_LEGACY})$`,
);

/**
 * Fixed heading vocabulary for reasoning-summary blocks. The first 16 words
 * are the original stripper's observed Cursor activity headings; the extra
 * six are the open-ended Gemini labels captured in the 2026-12 incident
 * (Delivering / Examining / Processing / Discovered / Acquiring / Final).
 *
 * Heading matching is intentionally a finite observed set rather than an
 * open-ended English-title regex: generic answer sections ("**Task
 * Summary**", "**Next Steps**", "**Key Findings**", "**Deployment
 * Complete**") are textually isomorphic to mirror headings, and the bridge's
 * fail-open delivery contract must not swallow a real reply. The body gate
 * below still has to match, so a known heading with generic prose stays
 * fail-open.
 */
const REASONING_KNOWN_HEADING_WORDS = [
  'Considering', 'Thinking', 'Planning', 'Inspecting', 'Exploring',
  'Reviewing', 'Troubleshooting', 'Diagnosing', 'Evaluating', 'Running',
  'Checking', 'Reading', 'Understanding', 'Analyzing', 'Debugging',
  'Responding',
];

/** Rule 1 (sentinel-prefixed block): the 16 classic words plus the observed
 *  Gemini incident labels. Matched against `raw.trimEnd()` so leading
 *  indentation never matches; the trailing `[^*\n]{0,80}` mirrors the
 *  original heading shape (e.g. "**Delivering Final Adaptation**"). */
const REASONING_SENTINEL_HEADING_RE = new RegExp(
  `^\\*\\*(?:${[
    ...REASONING_KNOWN_HEADING_WORDS,
    'Delivering', 'Examining', 'Processing', 'Discovered', 'Acquiring', 'Final',
  ].join('|')})\\b[^*\\n]{0,80}\\*\\*$`,
);

/**
 * Rule 2 (a reasoning summary appended after a real reply) only accepts the
 * original 16-word activity-heading vocabulary. Open-ended English gerund
 * headings are common as ordinary answer sections ("**Writing
 * Documentation**", "**Updating the Configuration**"), so the sentinel-prefixed
 * path (rule 1) uses the slightly larger observed set
 * (`REASONING_SENTINEL_HEADING_RE`) but never an open-ended title regex.
 * Case-sensitive, matching the released regex; matched against
 * `raw.trimEnd()` so leading indentation never matches.
 */
const REASONING_REPLY_HEADING_RE = new RegExp(
  `^\\*\\*(?:${REASONING_KNOWN_HEADING_WORDS.join('|')})\\b[^*\\n]{0,80}\\*\\*$`,
);

/**
 * Body evidence for the Cursor/Gemini reasoning mirror. Every first-person
 * branch is restricted to narration about the agent's OWN inspection,
 * reasoning or discovery. Generic task-execution / delivery / plan sentences
 * ("I'm updating the service now", "I've confirmed the release",
 * "I'll update the configuration", "Let me verify the deployment") are normal
 * user-facing status prose and must not satisfy the gate. The meta frames in
 * `INTERNAL_REASONING_BODY_RE` ("My latest progress ...", "This paragraph is
 * internal reasoning ...") are the strongest mirror signal and stay as-is.
 */
const REASONING_BODY_ING =
  '(?:reviewing|checking|reflecting|investigating|analyzing|analysing|looking|monitoring|waiting|noting|reading|scanning|examining|tracking|debugging|evaluating|planning|considering|thinking|exploring|summarizing|summarising|clarifying|pinpointing|inspecting|gathering|comparing|assessing|observing|validating|focusing|trying|continuing|rechecking|acknowledging|locating|finding|identifying|diagnosing|troubleshooting|responding|formulating|refining|digging)';

const REASONING_BODY_PAST =
  '(?:identified|unearthed|spotted|found|noticed|discovered|captured|gathered|received|located|isolated|reproduced|narrowed|pinned|determined|concluded|decided)';

const REASONING_BODY_BASE =
  '(?:check|look|inspect|review|dig|read|examine|investigate|analyze|analyse|recheck|trace|locate|find|search|grep|ensure|make sure|double-check|note|report|reply|respond|acknowledge|summarize|summarise|proceed|continue|wait|keep|skip)';

/** Positive internal-narration guard for Cursor/Gemini thought-summary bodies
 *  so normal English documentation ("Install the CLI with bun.", "I have just
 *  used bun for this guide.") is never stripped even under a bold heading. */
const INTERNAL_REASONING_BODY_RE = new RegExp([
  '^(?:(?:Okay|Alright|Hmm|Wait|Whoa|Wow|Now|Next|First|Finally|Great|Good|Actually|So|Well),\\s*)?',
  '(?:',
  [
    `I(?:['’]m|\\s+am)\\s+(?:(?:now|currently|just|still|also|about\\s+to)\\s+)?${REASONING_BODY_ING}\\b`,
    `I(?:['’]ve|\\s+have)\\s+(?:(?:just|already|successfully|now)\\s+)?${REASONING_BODY_PAST}\\b`,
    `I(?:['’]ll|\\s+will|\\s+need\\s+to|\\s+should|\\s+can\\s+now|\\s+just\\s+need\\s+to)\\s+${REASONING_BODY_BASE}\\b`,
    `Let\\s+me\\s+${REASONING_BODY_BASE}\\b`,
    `My\\s+(?:latest\\s+progress|analysis|current\\s+(?:focus|goal|plan|step)|next\\s+step|goal|plan)\\s+(?:has|is|aims|was|will)\\b`,
    `The\\s+user(?:['’]s\\s+(?:question|request|message|prompt)|\\s+(?:asked|wants|requested|replied|mentioned|is\\s+asking))\\b`,
    `This\\s+(?:paragraph\\s+is\\s+internal\\s+reasoning|finding\\s+appears\\s+to\\s+be|task\\s+(?:is|has|was))\\b`,
  ].join('|'),
  ')',
].join(''), 'i');

interface IndexedLine {
  start: number;
  raw: string;
  trimmed: string;
}

function splitIndexedLines(text: string): IndexedLine[] {
  const result: IndexedLine[] = [];
  let start = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i === text.length || text.charCodeAt(i) === 10 /* \n */) {
      const end = i > start && text.charCodeAt(i - 1) === 13 /* \r */ ? i - 1 : i;
      const raw = text.slice(start, end);
      result.push({ start, raw, trimmed: raw.trim() });
      start = i + 1;
    }
  }
  return result;
}

function stripCursorReasoningLeak(text: string, adoptMode = false): string {
  // `adoptMode` is the terminal `/adopt` contract: an adopted Cursor CLI is
  // botmux-unaware, so a literal leading BOTMUX_NOTHING_TO_SEND is ordinary
  // content (bridge-fallback-gate preserves sentinel text verbatim in adopt)
  // and must NOT be read as a silence signal. Rule 1 — the sentinel-prefixed
  // leak strip — is therefore disabled under adopt; rule 2 (reasoning suffix
  // after a real reply) still applies.
  // Cursor's mirror can append the model's internal planning/debug summary to
  // the same text-only assistant line that otherwise represents the final user
  // reply (or the standalone BOTMUX_NOTHING_TO_SEND silence sentinel). Single
  // O(n) pass over lines tracks code-fence state and sentinel-only prefixes so
  // adversarial long inputs, indented code blocks, or fenced Markdown examples
  // never trigger O(n^2) backtracking or false positives.
  const lines = splitIndexedLines(text);
  const n = lines.length;
  if (n < 2) return text;

  // Precompute the next non-empty line index after each line in O(n).
  const nextNonEmpty = new Int32Array(n).fill(-1);
  let nextIdx = -1;
  for (let i = n - 1; i >= 0; i--) {
    nextNonEmpty[i] = nextIdx;
    if (lines[i].trimmed.length > 0) nextIdx = i;
  }

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let seenContent = false;
  let onlySentinelsSoFar = true;
  let blankBefore = 0;

  for (let i = 0; i < n; i++) {
    const { raw, trimmed, start } = lines[i];

    // Track CommonMark fenced code blocks so Markdown examples inside code
    // fences are never truncated.
    const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(raw);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      const len = fenceMatch[1].length;
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
        fenceLen = len;
      } else if (ch === fenceChar && len >= fenceLen && /^[ \t]*$/.test(raw.slice(fenceMatch[0].length))) {
        inFence = false;
      }
      seenContent = true;
      onlySentinelsSoFar = false;
      blankBefore = 0;
      continue;
    }

    if (inFence) continue;

    if (trimmed.length === 0) {
      blankBefore++;
      continue;
    }

    if (seenContent) {
      const bodyIdx = nextNonEmpty[i];
      if (bodyIdx > i) {
        const blankAfter = bodyIdx - i - 1;
        const heading = raw.trimEnd();
        const bodyRaw = lines[bodyIdx].raw;
        // Skip Markdown indented code blocks (4+ spaces or leading tab) as body.
        if (/^(?: {4}|\t)/.test(bodyRaw)) {
          seenContent = true;
          if (!BRIDGE_SENTINEL_LINE_RE.test(trimmed)) onlySentinelsSoFar = false;
          blankBefore = 0;
          continue;
        }
        const bodyTrimmed = lines[bodyIdx].trimmed;

        // 1) Sentinel-prefixed Cursor/Gemini reasoning leak (supports 1-block \n\n,
        //    2-block \n, and 3-block [sentinel, heading, body] joins). The heading
        //    must be one of the observed mirror labels (finite set, not an
        //    open-ended title regex) and the body must match the tightened
        //    internal-narration gate; anything unproven stays fail-open so a
        //    real status/plan/conclusion reply after a sentinel is not silenced.
        //    Disabled in adopt mode: there the leading sentinel is content, not
        //    a silence signal (see stripCursorReasoningLeak's adoptMode note).
        if (!adoptMode && onlySentinelsSoFar && REASONING_SENTINEL_HEADING_RE.test(heading) && INTERNAL_REASONING_BODY_RE.test(bodyTrimmed)) {
          return text.slice(0, start).trimEnd();
        }

        // 2) Normal reply followed by a paragraph-separated reasoning summary
        //    whose heading uses the fixed known activity vocabulary (the
        //    released conservative set) plus the tightened internal-narration
        //    body gate. Open-ended gerund headings in ordinary answer sections
        //    are deliberately not matched here.
        if (blankBefore >= 1 && blankAfter >= 1 && REASONING_REPLY_HEADING_RE.test(heading) && INTERNAL_REASONING_BODY_RE.test(bodyTrimmed)) {
          return text.slice(0, start).trimEnd();
        }
      }
    }

    seenContent = true;
    if (!BRIDGE_SENTINEL_LINE_RE.test(trimmed)) onlySentinelsSoFar = false;
    blankBefore = 0;
  }

  return text;
}

const CURSOR_USER_QUERY_OPEN = '<user_query>';
const CURSOR_USER_QUERY_CLOSE = '</user_query>';
/** Cursor Agent prepends a localized `<timestamp>…</timestamp>` line to the
 * user message text inside transcript records (observed on 2026.08–2026.09
 * builds: 123/125 sampled user rows carry it before the `<user_query>`
 * envelope). It is Cursor metadata, not the submitted prompt; strip it so the
 * envelope unwrap and whole-input fingerprint/proof matching see the prompt. */
const CURSOR_TIMESTAMP_PREFIX_RE = /^<timestamp>[\s\S]*?<\/timestamp>\s*/;

/** Unwrap cursor-agent's outer `<user_query>\n...\n</user_query>` envelope on
 *  user transcript records, preserving any literal inner tags via lastIndexOf.
 *  A leading `<timestamp>…</timestamp>` prefix is removed first. */
export function unwrapCursorUserInput(content: string): string {
  let text = content;
  const timestampPrefix = CURSOR_TIMESTAMP_PREFIX_RE.exec(text);
  if (timestampPrefix) text = text.slice(timestampPrefix[0].length);
  if (!text.startsWith(CURSOR_USER_QUERY_OPEN)) return content;
  const afterOpen = CURSOR_USER_QUERY_OPEN.length;
  const innerStart = text.charCodeAt(afterOpen) === 10 /* \n */ ? afterOpen + 1 : afterOpen;
  const closeAt = text.lastIndexOf(CURSOR_USER_QUERY_CLOSE);
  if (closeAt < innerStart) return content;
  const trailing = text.slice(closeAt + CURSOR_USER_QUERY_CLOSE.length).trim();
  if (trailing.length > 0) return content;
  const innerEnd = closeAt > innerStart && text.charCodeAt(closeAt - 1) === 10 ? closeAt - 1 : closeAt;
  return text.slice(innerStart, innerEnd);
}

function eventFromLine(path: string, lineStart: number, obj: any, timestampMs: number, adoptMode = false): CodexBridgeEvent | undefined {
  const role = obj?.role ?? obj?.message?.role;
  const content = obj?.message?.content;
  if (role === 'user') {
    const raw = joinTextBlocks(content);
    const t = unwrapCursorUserInput(raw);
    if (!t) return undefined;
    return { uuid: `${path}:${lineStart}`, timestampMs, kind: 'user', text: t };
  }
  if (role === 'assistant') {
    // A turn ends with a text-only assistant line; any line carrying a
    // tool_use block is an intermediate step and must not be forwarded.
    if (hasToolUse(content)) return undefined;
    const t = stripCursorReasoningLeak(joinTextBlocks(content), adoptMode);
    if (!t) return undefined;
    return { uuid: `${path}:${lineStart}`, timestampMs, kind: 'assistant_final', text: t };
  }
  return undefined;
}

function isTurnEndedFooter(obj: unknown): boolean {
  return isStatusFooterObject(obj) && (obj as { type?: unknown }).type === 'turn_ended';
}

function failedTurnFromFooter(
  path: string,
  runStart: number,
  footer: any,
  events: readonly CodexBridgeEvent[],
): CodexBridgeEvent | undefined {
  if (footer.type !== 'turn_ended' || footer.status !== 'error') return undefined;
  if (events.at(-1)?.kind === 'assistant_final') return undefined;
  const summary = safeFailureSummary(footer.error);
  return {
    // The next turn writes its first line at this same offset.
    uuid: `${path}:${runStart}:turn_ended`,
    rolloutPath: path,
    rolloutOffset: runStart,
    timestampMs: Date.now(),
    kind: 'assistant_final',
    text: '',
    terminalStatus: 'failed',
    terminalErrorCode: codexTaskFailureCode(footer.error),
    ...(summary ? { terminalErrorSummary: summary } : {}),
  };
}

/** Leading bytes of a footer that is still being written (no closing brace
 *  yet). Only consulted for an unparseable EOF fragment at attach time. */
const STATUS_FOOTER_PREFIX = Buffer.from('{"type":"turn_ended"', 'utf8');

const PARSE_FAILED = Symbol('parse-failed');

function parseJsonBytes(bytes: Buffer): unknown {
  try { return JSON.parse(bytes.toString('utf8')); } catch { return PARSE_FAILED; }
}

interface CursorWindowScan {
  events: CodexBridgeEvent[];
  /** Absolute offset just past the window's last '\n' (= the window start
   *  when it holds none): the durable frontier of complete lines. */
  completeEnd: number;
  /** Absolute start of the trailing run of complete status-footer lines, if
   *  the complete lines end with one. Blank lines don't break the run. */
  footerRunStart: number | undefined;
  /** That trailing run already holds a `turn_ended` record. */
  footerRunEndedTurn: boolean;
  /** Raw bytes after the last '\n' (a line written without its '\n' yet). */
  tail: Buffer;
}

/** Walk the complete lines of `data` (file bytes starting at absolute offset
 *  `base`). Every offset comes from raw 0x0a positions, never from re-encoding
 *  decoded text: when `base` lands inside a multi-byte character (a stale
 *  offset after a footer rewrite, or an arbitrary tail-probe start) the decoded
 *  prefix gains U+FFFD replacement characters whose UTF-8 length differs from
 *  the original bytes, so `Buffer.byteLength(line)` arithmetic would push
 *  every later offset off the real line boundaries. Such a leading fragment
 *  simply fails JSON.parse here and costs nothing else. */
function scanCursorWindow(path: string, data: Buffer, base: number, emit: boolean, adoptMode = false): CursorWindowScan {
  const events: CodexBridgeEvent[] = [];
  const footerRun = new CursorFooterRunTracker();
  let footerRunEndedTurn = false;
  let segStart = 0;
  for (let nl = data.indexOf(0x0a); nl >= 0; nl = data.indexOf(0x0a, segStart)) {
    if (nl > segStart) {
      const lineStart = base + segStart;
      const obj = parseJsonBytes(data.subarray(segStart, nl));
      footerRun.observeParsed(lineStart, obj);
      if (obj !== PARSE_FAILED && emit) {
        // No per-event timestamp in Cursor's JSONL — stamp with the drain
        // wall-clock. Combined with byte-offset baselining at attach, this
        // keeps the CodexBridgeQueue freshness gates happy without a real
        // timestamp.
        const ev = isStatusFooterObject(obj)
          ? (footerRunEndedTurn ? undefined : failedTurnFromFooter(path, footerRun.start!, obj, events))
          : eventFromLine(path, lineStart, obj, Date.now(), adoptMode);
        if (ev) events.push(ev);
      }
      footerRunEndedTurn = footerRun.start !== undefined && (footerRunEndedTurn || isTurnEndedFooter(obj));
    }
    segStart = nl + 1;
  }
  return {
    events,
    completeEnd: base + segStart,
    footerRunStart: footerRun.start,
    footerRunEndedTurn,
    tail: data.subarray(segStart),
  };
}

function trimTrailingIncompleteUtf8(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  let i = buf.length - 1;
  let cont = 0;
  while (i >= 0 && cont < 3 && (buf[i] & 0xc0) === 0x80) {
    cont++;
    i--;
  }
  if (i < 0) return buf;
  const lead = buf[i];
  let expected = 1;
  if ((lead & 0x80) === 0) expected = 1;
  else if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  else return buf;
  return buf.length - i < expected ? buf.subarray(0, i) : buf;
}

function decodeBoundedPendingTail(buf: Buffer, maxBytes: number): string {
  const slice = buf.length > maxBytes ? trimTrailingIncompleteUtf8(buf.subarray(0, maxBytes)) : buf;
  let text = slice.toString('utf8');
  while (Buffer.byteLength(text, 'utf8') > maxBytes && text.length > 0) {
    text = text.slice(0, -1);
  }
  return text;
}

function captureBoundedPrefix(chunks: readonly Buffer[], extra: Buffer, maxBytes: number): Buffer {
  const parts: Buffer[] = [];
  let remaining = maxBytes;
  for (const chunk of chunks) {
    if (remaining <= 0) break;
    const take = Math.min(chunk.length, remaining);
    parts.push(chunk.subarray(0, take));
    remaining -= take;
  }
  if (remaining > 0 && extra.length > 0) {
    parts.push(Buffer.from(extra.subarray(0, Math.min(extra.length, remaining))));
  }
  return parts.length === 1 ? Buffer.from(parts[0]) : Buffer.concat(parts);
}

/** Increment-read the transcript from `fromOffset`. Same byte-offset contract
 *  as codex-transcript.drainCodexRollout so the worker reuses the same
 *  fs.watch / poll wakeup machinery and the shared CodexBridgeQueue.
 *
 *  Footer invariant: `newOffset` never advances past a trailing run of status
 *  footers (complete lines or a parseable EOF tail). The next turn rewrites
 *  from the footer's start, which is then exactly the committed offset. The
 *  cost is re-reading the ~40-300 byte footer on each poll; it re-parses to
 *  zero events, or to the same failed final under the same uuid, so nothing
 *  duplicates. A message line after the footer ends the run, so the frontier
 *  still only moves forward.
 *
 *  Reads are bounded and chunked so large increments or oversized lines cannot
 *  trigger unbounded heap/Buffer allocations, livelock at a single long line,
 *  or prematurely consume a non-EOF truncated tail as a complete JSON record. */
export function drainCursorTranscript(
  path: string,
  fromOffset: number,
  opts: {
    adoptMode?: boolean;
    identity?: CursorTranscriptIdentity;
    recovery?: boolean;
    maxDrainBytes?: number;
    maxLineBytes?: number;
    maxPendingTailBytes?: number;
  } = {},
): CursorDrainResult {
  if (!isValidByteOffset(fromOffset)) {
    return { events: [], newOffset: 0, pendingTail: '' };
  }
  // Adopt sessions preserve the sentinel as ordinary content (see
  // stripCursorReasoningLeak); the adapter spec and the adopt attach preamble
  // pass adoptMode=true. Spawned sessions default to the sentinel contract.
  const adoptMode = opts.adoptMode === true;
  // Missing / unreadable / symlink / non-regular file: keep the offset. Shrunk
  // below it: hold — Cursor's mirror can briefly disappear or shrink while it
  // rewrites, and replaying the full history would pollute attribution state
  // and can wedge a live turn behind old events. Wait for the mirror to grow
  // past the last consumed byte instead. (Because the offset is parked at the
  // footer start, the footer truncation itself lands on size === offset: an
  // idle tick.)
  const unchanged: CursorDrainResult = { events: [], newOffset: fromOffset, pendingTail: '' };
  let file: { fd: number; stat: Stats } | null;
  try { file = openSafeRegularFile(path, opts.identity); } catch { return unchanged; }
  if (!file) return unchanged;

  const events: CodexBridgeEvent[] = [];
  const footerRun = new CursorFooterRunTracker();
  let footerRunEndedTurn = false;
  let completeEnd = fromOffset;
  let lineStart = fromOffset;
  let lineChunks: Buffer[] = [];
  let lineBytes = 0;
  let lineOversized = false;
  let oversizedTailPreview: Buffer | undefined;
  let reachedEof = false;

  const maxDrainBytes = resolvePositiveLimit(opts.maxDrainBytes, CURSOR_MAX_DRAIN_BYTES);
  const maxLineBytes = resolvePositiveLimit(opts.maxLineBytes, CURSOR_MAX_LINE_BYTES);
  const maxPendingTailBytes = resolvePositiveLimit(opts.maxPendingTailBytes, CURSOR_MAX_PENDING_TAIL_BYTES);

  const processCompleteLine = (startOffset: number, lineBuf: Buffer | null): void => {
    if (lineBuf === null) {
      footerRun.observeParsed(startOffset, PARSE_FAILED);
      footerRunEndedTurn = false;
      return;
    }
    if (lineBuf.length === 0) return;
    const obj = parseJsonBytes(lineBuf);
    footerRun.observeParsed(startOffset, obj);
    if (obj !== PARSE_FAILED) {
      // No per-event timestamp in Cursor's JSONL — stamp with the drain
      // wall-clock. Combined with byte-offset baselining at attach, this
      // keeps the CodexBridgeQueue freshness gates happy without a real
      // timestamp.
      const ev = isStatusFooterObject(obj)
        ? (footerRunEndedTurn ? undefined : failedTurnFromFooter(path, footerRun.start!, obj, events))
        : eventFromLine(path, startOffset, obj, Date.now(), adoptMode);
      if (ev) events.push(ev);
    }
    footerRunEndedTurn = footerRun.start !== undefined && (footerRunEndedTurn || isTurnEndedFooter(obj));
  };

  const appendLineSegment = (seg: Buffer): void => {
    if (seg.length === 0) return;
    if (lineOversized) {
      lineBytes += seg.length;
      return;
    }
    if (lineBytes + seg.length > maxLineBytes) {
      oversizedTailPreview = captureBoundedPrefix(lineChunks, seg, maxPendingTailBytes);
      lineChunks = [];
      lineBytes += seg.length;
      lineOversized = true;
      return;
    }
    lineChunks.push(Buffer.from(seg));
    lineBytes += seg.length;
  };

  const finishLine = (finalSeg: Buffer): void => {
    const totalBytes = lineBytes + finalSeg.length;
    if (totalBytes > 0) {
      if (lineOversized || totalBytes > maxLineBytes) {
        processCompleteLine(lineStart, null);
      } else if (lineChunks.length === 0) {
        processCompleteLine(lineStart, finalSeg);
      } else {
        if (finalSeg.length > 0) lineChunks.push(Buffer.from(finalSeg));
        const fullLine = lineChunks.length === 1 ? lineChunks[0] : Buffer.concat(lineChunks, totalBytes);
        processCompleteLine(lineStart, fullLine);
      }
    }
    completeEnd = lineStart + totalBytes + 1;
    lineStart = completeEnd;
    lineChunks = [];
    lineBytes = 0;
    lineOversized = false;
    oversizedTailPreview = undefined;
  };

  try {
    const fileSize = file.stat.size;
    if (fileSize <= fromOffset) return unchanged;
    if (opts.recovery && fileSize - fromOffset > CURSOR_OPENING_ROW_MAX_BYTES) return unchanged;

    const windowLimit = fromOffset + Math.min(fileSize - fromOffset, maxDrainBytes);
    const chunkBuf = Buffer.allocUnsafe(Math.min(CURSOR_DRAIN_CHUNK_BYTES, Math.max(1, fileSize - fromOffset)));
    let readPos = fromOffset;

    // Phase 1: Bounded chunked scan up to windowLimit (or EOF). Read errors
    // propagate; short reads advance readPos and continue until budget or EOF.
    while (readPos < windowLimit) {
      const toRead = Math.min(chunkBuf.length, windowLimit - readPos);
      const n = readSync(file.fd, chunkBuf, 0, toRead, readPos);
      if (n <= 0) {
        reachedEof = true;
        break;
      }
      readPos += n;
      const view = chunkBuf.subarray(0, n);
      let segStart = 0;
      for (let nl = view.indexOf(0x0a); nl >= 0; nl = view.indexOf(0x0a, segStart)) {
        finishLine(view.subarray(segStart, nl));
        segStart = nl + 1;
      }
      if (segStart < n) {
        appendLineSegment(view.subarray(segStart, n));
      }
    }

    if (readPos >= fileSize) {
      reachedEof = true;
    }

    // Phase 2: If the bounded window made zero net forward progress (e.g. a
    // single oversized line crossing windowLimit), scan ONLY until that line's
    // '\n' or EOF in O(1) memory so the cursor cannot livelock.
    if (!reachedEof && (footerRun.start ?? completeEnd) === fromOffset) {
      while (readPos < fileSize) {
        const toRead = Math.min(chunkBuf.length, fileSize - readPos);
        const n = readSync(file.fd, chunkBuf, 0, toRead, readPos);
        if (n <= 0) {
          reachedEof = true;
          break;
        }
        readPos += n;
        const view = chunkBuf.subarray(0, n);
        const nl = view.indexOf(0x0a);
        if (nl >= 0) {
          finishLine(view.subarray(0, nl));
          if (completeEnd >= fileSize) reachedEof = true;
          break;
        }
        appendLineSegment(view);
      }
      if (readPos >= fileSize && lineBytes > 0) {
        reachedEof = true;
      }
    }
  } finally {
    closeSync(file.fd);
  }

  let footerRunStart = footerRun.start;
  let newOffset = completeEnd;
  let pendingTail = '';

  // Cursor frequently leaves the final JSON object at EOF without a trailing
  // newline until the next turn mutates the mirror. Only inspect a trailing
  // line without '\n' when we actually reached EOF — never when the drain was
  // capped mid-file by maxDrainBytes.
  if (reachedEof && lineBytes > 0) {
    if (lineOversized) {
      pendingTail = decodeBoundedPendingTail(oversizedTailPreview ?? Buffer.alloc(0), maxPendingTailBytes);
    } else {
      const tailBuf = lineChunks.length === 1 ? lineChunks[0] : Buffer.concat(lineChunks, lineBytes);
      const obj = parseJsonBytes(tailBuf);
      if (obj === PARSE_FAILED) {
        pendingTail = decodeBoundedPendingTail(tailBuf, maxPendingTailBytes);
      } else if (isStatusFooterObject(obj)) {
        footerRunStart ??= completeEnd;
        const ev = footerRunEndedTurn ? undefined : failedTurnFromFooter(path, footerRunStart, obj, events);
        if (ev) events.push(ev);
      } else {
        const ev = eventFromLine(path, completeEnd, obj, Date.now(), adoptMode);
        if (!opts.recovery || ev?.kind === 'assistant_final') {
          footerRunStart = undefined;
          if (ev) events.push(ev);
          newOffset = completeEnd + lineBytes;
        }
      }
    }
  }
  if (footerRunStart !== undefined) {
    newOffset = footerRunStart;
    pendingTail = '';
  }
  return { events, newOffset, pendingTail };
}

/**
 * Scan the whole transcript for the `/adopt` preamble without retaining its
 * full event history. Ordinary drains stay bounded to one window; this adapter
 * folds every window before moving to the next and keeps only the latest
 * displayable completed turn. The returned zero or two events preserve
 * extractLastCodexTurn's pairing semantics, including skipping an unanswered
 * tail or an empty failed final after an earlier usable answer.
 */
export function scanCursorAdoptPreambleEvents(path: string): CodexBridgeEvent[] {
  let offset = 0;
  let latestUser: CodexBridgeEvent | undefined;
  let latestTurn: { user: CodexBridgeEvent; assistant: CodexBridgeEvent } | undefined;
  while (true) {
    const batch = drainCursorTranscript(path, offset, { adoptMode: true });
    for (const event of batch.events) {
      if (event.kind === 'user') {
        latestUser = event;
      } else if (event.kind === 'assistant_final' && latestUser
        && (event.text || event.terminalStatus !== 'failed')) {
        latestTurn = { user: latestUser, assistant: event };
      }
    }
    if (batch.newOffset === offset) break;
    offset = batch.newOffset;
  }
  return latestTurn ? [latestTurn.user, latestTurn.assistant] : [];
}

export function recoverCursorAllocatedFollowUps(
  identity: CursorAllocatedTranscript,
  pending: readonly {
    offsetAtMark?: number;
    ambiguousTailOffset?: number;
    matches: (text: string) => boolean;
  }[],
  wasRetired: (text: string) => boolean,
  cursor?: { offset: number; collecting: boolean },
): { offset: number; snapshot: CursorDrainResult } | undefined {
  if (!isValidByteOffset(identity?.openingEnd)) return undefined;
  if (cursor !== undefined && !isValidByteOffset(cursor.offset)) return undefined;
  const offsetAtMark = pending[0]?.offsetAtMark;
  if (offsetAtMark !== undefined && !isValidByteOffset(offsetAtMark)) return undefined;
  if (!cursor?.collecting && offsetAtMark === undefined) return undefined;
  const start = Math.max(identity.openingEnd, cursor?.offset ?? 0, cursor?.collecting ? 0 : offsetAtMark ?? 0);
  const result = drainCursorTranscript(identity.path, start, { identity, recovery: true });
  const events: CodexBridgeEvent[] = [];
  let offset = start;
  let next = 0;
  let collecting = cursor?.collecting === true;
  let settledCount = 0;
  let unfinishedUserOffset: number | undefined;
  let blockedAt: number | undefined;
  for (const event of result.events) {
    if (event.kind === 'assistant_final') {
      if (collecting) {
        events.push(event);
        collecting = false;
        settledCount = events.length;
        unfinishedUserOffset = undefined;
      }
      continue;
    }
    if (event.kind !== 'user') continue;
    const rawUserOffset = event.uuid.slice(identity.path.length + 1);
    const userOffset = /^\d+$/.test(rawUserOffset) ? Number(rawUserOffset) : NaN;
    if (!isValidByteOffset(userOffset)) {
      blockedAt = unfinishedUserOffset;
      if (blockedAt === undefined) return undefined;
      break;
    }
    const owner = pending[next];
    if (wasRetired(event.text)) {
      if (collecting || events.length > 0 || pending.some(mark => mark.matches(event.text))) {
        blockedAt = unfinishedUserOffset ?? userOffset;
        break;
      }
      continue;
    }
    if (!owner || !isValidByteOffset(owner.offsetAtMark) || userOffset < owner.offsetAtMark || collecting
      || userOffset === owner.ambiguousTailOffset || !owner.matches(event.text)
      || pending.some((mark, ordinal) => ordinal !== next && mark.matches(event.text))) {
      blockedAt = unfinishedUserOffset ?? userOffset;
      break;
    }
    if (events.length === 0) offset = userOffset;
    event.verifiedCursorHcInput = true;
    events.push(event);
    collecting = true;
    unfinishedUserOffset = userOffset;
    next++;
  }
  if (blockedAt !== undefined) {
    if (settledCount === 0) return undefined;
    return { offset, snapshot: { events: events.slice(0, settledCount), newOffset: blockedAt, pendingTail: '' } };
  }
  if (events.length === 0) return undefined;
  return { offset, snapshot: { ...result, events } };
}

const BASELINE_PROBE_BYTES = 64 * 1024;

/** Attach-time baseline for an EXISTING cursor transcript — the cursor
 *  counterpart of jsonl-cursor's baselineJsonlCursor: history stays behind the
 *  returned offset and is never re-ingested, but the offset REWINDS to the
 *  start of a trailing status footer so the next turn's footer-truncating
 *  rewrite begins exactly at the committed offset instead of behind it.
 *
 *  Only a footer EOF tail (complete, or still being written) rewinds to its
 *  start. Any other bytes after the last '\n' are history:
 *  - a COMPLETE record left without its '\n' is skipped in both modes — the
 *    cursor drain consumes a parseable EOF object as an event, so leaving it
 *    pending would replay that old prompt / reply with a fresh timestamp
 *    (a phantom local turn, or a bogus match for a same-fingerprint retry);
 *  - a window with no '\n' at all is skipped (baselineJsonlCursor's
 *    single-partial-line rule);
 *  - an unfinished fragment after complete lines is skipped with `skipTail`
 *    (adopt, 'baseline-existing-skip-tail': old in-flight output, like the
 *    plain size baseline it replaces) and otherwise kept as the pending tail
 *    exactly like baselineJsonlCursor (zero-prompt resume, codexBridgeAttach's
 *    'baseline-existing').
 *
 *  ONE stat-bounded read of the last 64 KiB decides the frontier, so no second
 *  stat can disagree with it; all offsets are raw-byte positions (see
 *  scanCursorWindow), so a probe start inside a multi-byte character cannot
 *  shift the result. A non-regular file (FIFO, directory) is opened without
 *  blocking and reported as empty. Returns undefined when the file is
 *  missing/unreadable so the caller keeps its existing degrade path. */
export function baselineCursorTranscript(path: string, opts: { skipTail?: boolean; identity?: CursorTranscriptIdentity } = {}): (JsonlCursor & { ambiguousTailOffset?: number }) | undefined {
  let file: { fd: number; stat: Stats } | null;
  try { file = openSafeRegularFile(path, opts.identity); } catch { return undefined; }
  // FIFO / directory / device: no transcript content — the same answer the
  // stat-size baselines give for it (size 0), without blocking in open(2).
  if (!file) return opts.identity ? undefined : { newOffset: 0, pendingTail: '' };
  const { fd, stat } = file;
  const size = stat.size;
  try {
    if (size === 0) return { newOffset: 0, pendingTail: '' };
    const probeStart = Math.max(0, size - BASELINE_PROBE_BYTES);
    const { data } = readExactUpTo(fd, probeStart, size - probeStart);
    const readEnd = probeStart + data.length;
    // A probe that starts mid-file begins with the back half of some line;
    // drop it rather than guess whether it is a line start.
    let skip = 0;
    if (probeStart > 0) {
      const firstNl = data.indexOf(0x0a);
      // One very long partial line: history (same as baselineJsonlCursor).
      if (firstNl < 0) return { newOffset: readEnd, pendingTail: '' };
      skip = firstNl + 1;
    }
    const scan = scanCursorWindow(path, data.subarray(skip), probeStart + skip, false);
    const tailStart = scan.completeEnd;
    let footerRunStart = scan.footerRunStart;
    if (scan.tail.length === 0) return { newOffset: footerRunStart ?? tailStart, pendingTail: '' };

    const obj = parseJsonBytes(scan.tail);
    const prefixLength = opts.identity
      ? Math.min(scan.tail.length, STATUS_FOOTER_PREFIX.length) : STATUS_FOOTER_PREFIX.length;
    const tailIsFooter = obj === PARSE_FAILED
      ? scan.tail.subarray(0, prefixLength).equals(STATUS_FOOTER_PREFIX.subarray(0, prefixLength))
      : isStatusFooterObject(obj);
    if (tailIsFooter) return {
      newOffset: footerRunStart ?? tailStart,
      pendingTail: '',
      ...(opts.identity && obj === PARSE_FAILED && prefixLength < 3 ? { ambiguousTailOffset: tailStart } : {}),
    };
    // Non-footer tail: history (see the doc comment for the three cases).
    if (opts.skipTail || obj !== PARSE_FAILED || data.indexOf(0x0a) < 0) {
      return { newOffset: readEnd, pendingTail: '' };
    }
    // Unfinished fragment, zero-prompt resume: pending like baselineJsonlCursor
    // (holding before a footer run ahead of it costs nothing — the fragment is
    // never committed past either way).
    return footerRunStart !== undefined
      ? { newOffset: footerRunStart, pendingTail: '' }
      : { newOffset: tailStart, pendingTail: scan.tail.toString('utf8') };
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}
