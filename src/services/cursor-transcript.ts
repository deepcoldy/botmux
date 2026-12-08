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
 *
 * Cursor's JSONL carries no per-event timestamp, so the worker baselines this
 * transcript by byte offset at adopt time (history is behind the offset and
 * never re-ingested) and stamps live events with the drain wall-clock. That's
 * why every emitted event uses `Date.now()` for `timestampMs` — enough for the
 * shared CodexBridgeQueue's freshness gates given the offset baseline.
 *
 * Pure I/O. Attribution belongs in CodexBridgeQueue.
 */
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isCursorInputMarker, readCursorInputMarker, type CodexBridgeEvent } from './codex-transcript.js';
import type { JsonlCursor } from './jsonl-cursor.js';
import {
  BRIDGE_NOTHING_TO_SEND_SENTINEL,
  BRIDGE_NO_REPLY_SENTINEL_LEGACY,
} from './bridge-fallback-gate.js';
import { listProcessOpenFiles } from '../utils/process-open-files.js';
import { CursorFooterRunTracker, isCursorStatusFooterObject as isStatusFooterObject } from './cursor-footer-run.js';


const CHAT_ID_RE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ALLOCATED_CHAT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CURSOR_OPENING_ROW_MAX_BYTES = 512 * 1024;
const CURSOR_STORE_DB_PATH_RE = new RegExp(`/\\.cursor/chats/[^/]+/(${CHAT_ID_RE})/store\\.db(-wal|-shm)?$`, 'i');
const CURSOR_TRANSCRIPT_PATH_RE = new RegExp(`/agent-transcripts/(${CHAT_ID_RE})/\\1\\.jsonl$`, 'i');
const SESSION_ID_LINE_RE = new RegExp(`^<session_id>(${CHAT_ID_RE})<\/session_id>$`, 'i');
const MARKER_HEAD_BYTES = 256 * 1024;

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
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return undefined;
      const buffer = Buffer.alloc(Math.min(stat.size, CURSOR_OPENING_ROW_MAX_BYTES));
      const data = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0));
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
  if (!chatId || !existsSync(projectsRoot)) return undefined;
  let slugs: string[];
  try { slugs = readdirSync(projectsRoot); } catch { return undefined; }
  for (const slug of slugs) {
    const candidate = join(projectsRoot, slug, 'agent-transcripts', chatId, `${chatId}.jsonl`);
    if (existsSync(candidate)) return candidate;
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

/** Only successful reads are cached. The identity comes from the OPENED file,
 * not a prior path stat, so replacement cannot inherit the old marker even when
 * size and mtime are preserved. */
const markerHeadCache = new Map<string, {
  identity: CursorFileIdentity;
  opening: CursorOpeningUserIdentity | undefined;
  readAtMs: number;
}>();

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

function readCursorOpeningUserIdentity(path: string): CursorOpeningUserRead | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)); } catch { return undefined; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return undefined;
    const identity: CursorFileIdentity = {
      dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs,
    };
    const cached = markerHeadCache.get(path);
    if (cached && sameCursorFileIdentity(cached.identity, identity)
      && Date.now() - cached.readAtMs >= MARKER_CACHE_COARSE_STAT_GRACE_MS) {
      return { identity, opening: cached.opening };
    }
    const buf = Buffer.alloc(MARKER_HEAD_BYTES);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const opening = parseCursorOpeningUserIdentity(buf.subarray(0, n).toString('utf8'));
    markerHeadCache.set(path, { identity, opening, readAtMs: Date.now() });
    return { identity, opening };
  } catch {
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
  if (!new RegExp(`^${CHAT_ID_RE}$`, 'i').test(sessionId)
    || !isCursorInputMarker(options?.spawnMarker)) return undefined;
  const dir = join(projectsRoot, cursorProjectSlug(cwd), 'agent-transcripts');
  if (!existsSync(dir)) return undefined;
  let names: string[];
  try { names = readdirSync(dir); } catch { return undefined; }
  const wanted = sessionId.toLowerCase();
  const chatName = new RegExp(`^${CHAT_ID_RE}$`, 'i');
  let found: { chatId: string; path: string } | undefined;
  for (const name of names) {
    if (!chatName.test(name)) continue;
    const path = join(dir, name, `${name}.jsonl`);
    const opening = readCursorOpeningUserIdentity(path)?.opening;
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

/** Rule 1 heading words in the ORIGINAL released set: the 16 classic words
 *  plus the first six empirically observed Gemini labels. This tier keeps the
 *  released body gate (`INTERNAL_REASONING_BODY_RE`) unchanged. */
const REASONING_SENTINEL_HEADING_WORDS_LEGACY = [
  ...REASONING_KNOWN_HEADING_WORDS,
  'Delivering', 'Examining', 'Processing', 'Discovered', 'Acquiring', 'Final',
];

/** The 22 additional empirically observed Cursor/Gemini mirror heading verbs
 *  added by this PR. Several are delivery/completion-flavoured
 *  (`Completing`, `Submitting`, `Sending`, `Finalizing`), so this tier must
 *  NOT reuse the broad legacy body gate: it requires the stricter
 *  first-person cognition / protocol-narration evidence below (R2 review
 *  6241971885 P2-1). Never an open-ended gerund regex, so ordinary
 *  task-output headings like "**Deploying Service**" stay fail-open. */
const REASONING_SENTINEL_HEADING_WORDS_EXPANDED = [
  'Confirming', 'Finalizing', 'Refining', 'Completing', 'Resolving',
  'Acknowledging', 'Concluding', 'Synthesizing', 'Submitting', 'Validating',
  'Monitoring', 'Observing', 'Verifying', 'Clarifying', 'Discovering',
  'Waiting', 'Uncovering', 'Identifying', 'Addressing',
  'Sending', 'Transmitting', 'Receiving',
];

const REASONING_SENTINEL_HEADING_WORDS = [
  ...REASONING_SENTINEL_HEADING_WORDS_LEGACY,
  ...REASONING_SENTINEL_HEADING_WORDS_EXPANDED,
];

const REASONING_EXPANDED_HEADING_WORDS = new Set(REASONING_SENTINEL_HEADING_WORDS_EXPANDED);

/** Rule 1 (sentinel-prefixed block) heading matcher. The leading word is
 *  captured (group 1) so the caller can pick the tier-specific body gate.
 *  The tail is printable ASCII excluding `*` plus common Latin typographic
 *  punctuation (curly quotes/apostrophes, dashes, ellipsis): mixed-language
 *  headings like "**Reviewing 配置**" still never match, while a real mirror
 *  heading such as "**Debugging Cursor’s Shell Behavior**" does. Matched
 *  against `raw.trimEnd()` so leading indentation never matches. */
const REASONING_SENTINEL_HEADING_RE = new RegExp(
  `^\\*\\*(${REASONING_SENTINEL_HEADING_WORDS.join('|')})\\b[ -)+-~‘’‚‛“”„–—…]{0,80}\\*\\*$`,
);

/**
 * Rule 2 (a reasoning summary appended after a real reply) only accepts the
 * original 16-word activity-heading vocabulary. Open-ended English gerund
 * headings are common as ordinary answer sections ("**Writing
 * Documentation**", "**Updating the Configuration**"), so the sentinel-prefixed
 * path (rule 1) uses the finite observed set (`REASONING_SENTINEL_HEADING_RE`)
 * while rule 2 stays strictly on the 16-word vocabulary.
 * Case-sensitive, matching the released regex; matched against
 * `raw.trimEnd()` so leading indentation never matches.
 */
const REASONING_REPLY_HEADING_RE = new RegExp(
  `^\\*\\*(?:${REASONING_KNOWN_HEADING_WORDS.join('|')})\\b[^*\\n]{0,80}\\*\\*$`,
);

/**
 * Body evidence for the Cursor/Gemini reasoning mirror (shared by Rule 1 and
 * Rule 2). Every first-person branch is restricted to narration about the
 * agent's OWN inspection, reasoning or discovery. Generic task-execution /
 * delivery / plan sentences ("I'm updating the service now", "I've confirmed
 * the release", "I'll update the configuration", "Let me verify the
 * deployment") are normal user-facing status prose and must not satisfy the
 * gate. Kept strictly unchanged for Rule 2 so post-reply sections never
 * regress.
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

/** R7 convergence (reviews 6250753346 / 6250829927): for the 22 EXPANDED
 *  heading words added by this PR, Rule 1 strips ONLY on an explicit
 *  meta-monologue self-reference (`internal monologue` / `internal
 *  reasoning` / `paragraph is internal`), anchored in first-person narration.
 *  The self-silence markers (BOTMUX_NOTHING_TO_SEND / --response-kind final /
 *  synthetic background) are excluded: R7 P2-1 showed they occur in normal
 *  answer recommendations and flag-verification sentences. The original 22
 *  LEGACY heading words keep the released `INTERNAL_REASONING_BODY_RE` gate. */
const SENTINEL_META_MONOLOGUE_RE =
  /internal\s+monologue|internal\s+reasoning|paragraph\s+is\s+internal/i;

/** R6 anchoring (review 6249264996 P2-1): the strict signature must occur in
 *  the model's OWN first-person mirror narration. A bare CLI instruction
 *  ("Run botmux send --response-kind final ..."), a definition of the term
 *  "internal reasoning", or a sentinel explanation is ordinary protocol
 *  documentation, not a mirror leak, and must stay visible. */
const SENTINEL_FIRST_PERSON_NARRATION_RE =
  /^(?:(?:Okay|Alright|Hmm|Wait|Whoa|Wow|Now|Next|First|Finally|Great|Good|Actually|So|Well),\s*)?(?:I(?:['’]m|['’]ve|\s+am|\s+have)\b|My\s+[A-Za-z])/i;

/** High-precision alert / failure constructions scanned over the EXACT span
 *  that Rule 1/2 would delete (heading line through EOF). These require a
 *  failure/negation predicate, an HTTP status, or a Chinese failure signal;
 *  ordinary debug-topic wording such as "error handling" does not match
 *  (R4 P3). The span includes the heading so a failure STATUS heading like
 *  "**Confirming Response Failed**" is caught, while a topic heading like
 *  "**Debugging Error Handling**" is not. */
const SENTINEL_FAIL_OPEN_GUARD_RE =
  /\b(?:not|never|cannot|wasn['’]t|weren['’]t|isn['’]t|aren['’]t|doesn['’]t|don['’]t|didn['’]t|couldn['’]t|shouldn['’]t|wouldn['’]t|haven['’]t|hasn['’]t|hadn['’]t|can['’]t|won['’]t)\b|\bno\s+(?:final\s+)?(?:response|reply|message|delivery|send|sends|notification|alert|report|result|output|turn|request|task)\b[^.\n]{0,60}?\b(?:delivered|sent|received|arrived|completed|succeeded|rejected|denied|failed|dropped|lost|undelivered)\b|\b(?:was|were|is|are|been|be|has|have|had)\s+(?:not\s+)?(?:rejected|denied|failed|dropped|lost|undelivered|errored|unsuccessful|timed\s+out)\b|\b(?:was|were|is|are|been|be|has|have|had)\s+(?:not|n['’]t)\s+(?:delivered|sent|received|arrived|completed|succeeded|successful|acknowledged|finished)\b|\bHTTP\s*[45]\d{2}\b|\bstatus\s+[45]\d{2}\b|\b(?:delivery|deliver|send|sending|response|reply|message|notification|alert|api|http|request|task|job|build|test|deploy|deployment|upload|download|publish|webhook|callback|queue|turn)\b[^.\n]{0,60}\b(?:fail(?:ed|ure|ures|ing)?|errors?|errored|unsuccessful|reject(?:ed|ion)?|denied|timeout|timed\s+out|undelivered|exception|crash(?:ed)?|missing|unable)\b|\b(?:fail(?:ed|ure|ures|ing)?|errors?|errored|unsuccessful|reject(?:ed|ion)?|denied|timeout|timed\s+out|undelivered|exception|crash(?:ed)?)\b[^.\n]{0,40}\b(?:delivery|response|reply|message|notification|send|request|task|job|build|deploy|api|http)\b|\b(?:rejected|denied|undelivered|timeout|timed\s+out|exception|crashed?|crashing|unsuccessful|retr(?:y|ies|ied|ying)|pending|approvals?|unable|missing)\b|发送失败|投递失败|发送出错|投递出错|发送异常|投递异常|发送不成功|没有发送成功|未发送成功|未送达|无法送达|送达失败|请重试/i;

/** Engineering / task-delivery report markers. Scanned over the WHOLE span
 *  that would be deleted (every line, not just the candidate body), so a
 *  qualifying first block cannot authorize deleting a later real report
 *  paragraph (R4 P2-1). Any hit is fail-open: the original text is kept. */
const SENTINEL_ENGINEERING_REPORT_RE =
  /\b(?:fixed|fix|fixes|fixing|patch(?:ed|ing)?|implement(?:ed|ing|ation)?|added|adds|adding|wrote|written|rewrote|updated|updates|updating|modified|modifies|changed|changes|created|creates|built|builds|deployed|deploys|deploying|shipped|ships|merged|merges|committed|commits|pull\s+request|documentation|docs|readme|refund|refunds|customer|payment|payments|invoice|order|orders|package|packages|packaged|arrived|shipment|release\s+candidate|service\s+update|configuration|config(?:uration)?\s+(?:is\s+)?(?:below|above|as\s+follows)|audit\s+summary|requested\s+documentation|parsing\s+logic|code\s+fix|health\s+checks?\s+passed|all\s+checks\s+passed|tests?\s+(?:pass|passed|fail|failed|green)|configuration\s+issue|root\s+cause)\b|[A-Z][A-Z0-9_]{2,}\s*=\s*\S+/i;

/** Per-line safety signal for the O(n) suffix precompute in
 *  stripCursorReasoningLeak. The guard/engineering regexes are line-local
 *  (their bounded windows never cross \n), so testing each line is equivalent
 *  to scanning the whole deletion span while avoiding the O(n^2) per-candidate
 *  slice+regex that R5 perf review flagged. */
function sentinelLineUnsafe(rawLine: string): boolean {
  return SENTINEL_FAIL_OPEN_GUARD_RE.test(rawLine) || SENTINEL_ENGINEERING_REPORT_RE.test(rawLine);
}

/** A line that starts a new Markdown block which may belong to the retained
 *  answer even without a preceding blank line (ATX heading, list item, fenced
 *  code, blockquote, horizontal rule). The Rule 1 body run must stop here so
 *  such structure is not swallowed as a soft-wrapped mirror continuation
 *  (R8 supplemental P2, review 6251031999). */
function isMarkdownBlockBoundary(rawLine: string): boolean {
  return /^\s{0,3}(?:#{1,6}(?:\s|$)|(?:[-*+]|\d+[.)])\s|(?:`{3,}|~{3,})|>|(?:[-*_]\s*){3,}$)/.test(rawLine);
}

/** Rule 1 positive evidence on the candidate heading's immediate body line.
 *  v7 contract (R7 reviews 6250753346 / 6250829927):
 *  - EXPANDED heading words (the 22 added by this PR): first-person mirror
 *    narration (`SENTINEL_FIRST_PERSON_NARRATION_RE`) AND explicit
 *    meta-monologue signature (`SENTINEL_META_MONOLOGUE_RE`).
 *  - LEGACY heading words (the original released 22): the released broad
 *    `INTERNAL_REASONING_BODY_RE` gate only.
 *  Deletion is block-scoped at the call site. */
function isSentinelRule1Evidence(bodyTrimmed: string, expandedHeading: boolean): boolean {
  if (expandedHeading) {
    return SENTINEL_FIRST_PERSON_NARRATION_RE.test(bodyTrimmed)
      && SENTINEL_META_MONOLOGUE_RE.test(bodyTrimmed);
  }
  return INTERNAL_REASONING_BODY_RE.test(bodyTrimmed);
}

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

function stripCursorReasoningLeakOnce(text: string, adoptMode = false): string {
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

  // O(n) precompute of lines carrying a fail-open real-report/alert signal,
  // plus a suffix flag so each candidate heading's deletion span is checked in
  // O(1) (the per-candidate slice+regex was O(n^2), R5 perf review).
  const unsafeLine = new Uint8Array(n);
  // Rule 2 deletes heading-to-EOF, so its suffix safety also includes cross-line
  // windows; Rule 1's block range uses the pure per-line flags so a later
  // retained paragraph cannot pollute the proven block (R7 supp P3b).
  const unsafeRule2Line = new Uint8Array(n);
  for (let k = 0; k < n; k++) {
    if (sentinelLineUnsafe(lines[k].raw)) {
      unsafeLine[k] = 1;
      unsafeRule2Line[k] = 1;
    }
    // Cross-line constructs (e.g. `No\nfinal response was delivered.`,
    // `NAME=\nvalue`) are invisible to per-line tests; check adjacent pairs in
    // O(n) so Rule 2's EOF span keeps whole-span signal equivalence (R7 P2-2).
    if (k + 1 < n && sentinelLineUnsafe(lines[k].raw + '\n' + lines[k + 1].raw)) {
      unsafeRule2Line[k] = 1;
    }
    // Three-line window covers a cross-blank construct (`No\n\nfinal …`).
    if (k + 2 < n && sentinelLineUnsafe(lines[k].raw + '\n' + lines[k + 1].raw + '\n' + lines[k + 2].raw)) {
      unsafeRule2Line[k] = 1;
    }
  }
  const unsafeSuffix = new Uint8Array(n + 1);
  for (let k = n - 1; k >= 0; k--) {
    unsafeSuffix[k] = unsafeSuffix[k + 1] || unsafeRule2Line[k];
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
        // Skip Markdown indented code blocks (4+ columns, including 0-3 spaces
        // followed by a tab per CommonMark tab expansion) as body.
        if (/^(?: {4}| {0,3}\t)/.test(bodyRaw)) {
          seenContent = true;
          if (!BRIDGE_SENTINEL_LINE_RE.test(trimmed)) onlySentinelsSoFar = false;
          blankBefore = 0;
          continue;
        }
        const bodyTrimmed = lines[bodyIdx].trimmed;

        // 1) Sentinel-prefixed Cursor/Gemini reasoning leak (supports 1-block \n\n,
        //    2-block \n, and 3-block [sentinel, heading, body] joins). The heading
        //    must match the finite observed heading set. Positive evidence is
        //    tiered (see isSentinelRule1Evidence): the original 22 heading
        //    words keep the released broad gate; the 22 new words strip only on
        //    explicit meta-monologue / strict protocol markers. Independently,
        //    the EXACT span that would be deleted (heading through EOF) is
        //    scanned for real-report / alert signals; any hit fails open so the
        //    first block's evidence cannot authorize deleting later paragraphs
        //    (R4 review 6245269741). Anything unproven stays visible.
        //    Disabled in adopt mode: there the leading sentinel is content, not
        //    a silence signal (see stripCursorReasoningLeak's adoptMode note).
        //    `onlySentinelsSoFar` turns false on the first non-sentinel line,
        //    so the span slice runs at most once per call (O(n) overall).
        const sentinelHeadingMatch = REASONING_SENTINEL_HEADING_RE.exec(heading);
        const rule1Evidence = sentinelHeadingMatch
          && isSentinelRule1Evidence(bodyTrimmed, REASONING_EXPANDED_HEADING_WORDS.has(sentinelHeadingMatch[1]));
        if (!adoptMode && onlySentinelsSoFar && rule1Evidence) {
          // R7 block scope (reviews 6250753346 / 6250829927): the deletion
          // extent is the heading line through the contiguous non-empty body
          // run (soft-wrapped lines included), NOT to EOF. Safety is checked
          // only over this block; later paragraphs are retained and cannot
          // veto the proven cleanup.
          let blockLast = bodyIdx;
          while (blockLast + 1 < n
              && lines[blockLast + 1].trimmed.length > 0
              && !isMarkdownBlockBoundary(lines[blockLast + 1].raw)) {
            blockLast++;
          }
          let blockUnsafe = false;
          for (let k = i; k <= blockLast; k++) {
            if (unsafeLine[k]) { blockUnsafe = true; break; }
          }
          if (!blockUnsafe) {
            const prefix = text.slice(0, start).trimEnd();
            const nextKeep = nextNonEmpty[blockLast];
            if (nextKeep === -1) {
              return prefix;
            }
            // Start the retained suffix at the next content line's exact offset
            // so its own leading indentation (e.g. a 4-space indented code
            // block) is preserved; trimStart() here corrupted code structure
            // (R7 supplementary P2).
            const suffix = text.slice(lines[nextKeep].start);
            return `${prefix}\n\n${suffix}`;
          }
        }

        // 2) Normal reply followed by a paragraph-separated reasoning summary
        //    whose heading uses the fixed known activity vocabulary (the
        //    released conservative set) plus the original internal-narration
        //    body gate. Requires `!onlySentinelsSoFar` so a sentinel-prefixed
        //    block (including under adoptMode or with a mixed-language heading)
        //    cannot bypass Rule 1 through Rule 2. The same whole-span safety
        //    check applies so a real trailing report/alert is never deleted.
        if (!onlySentinelsSoFar && blankBefore >= 1 && blankAfter >= 1
            && REASONING_REPLY_HEADING_RE.test(heading) && INTERNAL_REASONING_BODY_RE.test(bodyTrimmed)
            && unsafeSuffix[i] === 0) {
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

/** Repeatedly apply the single-pass Rule 1/2 strip so consecutive qualifying
 *  mirror blocks separated by blank lines are all removed (R7 supplementary
 *  P3a). After removal, a leading run of standalone sentinel lines is dropped
 *  when real content remains (so the protocol token never reaches the card,
 *  R7 main P3); a bare sentinel-only result is kept as genuine silence. */
function stripCursorReasoningLeak(text: string, adoptMode = false): string {
  if (adoptMode) return stripCursorReasoningLeakOnce(text, true);
  let current = text;
  let changed = false;
  // Each successful round removes at least one block and shortens the text, so
  // iteration terminates; the cap only guards pathological inputs (R8 P2: an
  // 9-block probe must all be removed).
  for (let round = 0; round < 64; round++) {
    const next = stripCursorReasoningLeakOnce(current, false);
    if (next === current) break;
    current = next;
    changed = true;
  }
  if (changed) {
    // Drop a mixed prefix of blank lines and standalone sentinel lines (current
    // + legacy token, possibly separated by blanks) until the first real content
    // line; that line's own indentation is preserved (R8 main P3 / supp P2).
    const outLines = current.split('\n');
    let p = 0;
    let sawSentinel = false;
    while (p < outLines.length) {
      const t = outLines[p].trim();
      if (t === '') { p++; continue; }
      if (BRIDGE_SENTINEL_LINE_RE.test(t)) { sawSentinel = true; p++; continue; }
      break;
    }
    if (sawSentinel && p < outLines.length) {
      const rest = outLines.slice(p).join('\n');
      if (rest.trim().length > 0) return rest;
    }
  }
  return current;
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
  let segStart = 0;
  for (let nl = data.indexOf(0x0a); nl >= 0; nl = data.indexOf(0x0a, segStart)) {
    if (nl > segStart) {
      const lineStart = base + segStart;
      const obj = parseJsonBytes(data.subarray(segStart, nl));
      footerRun.observeParsed(lineStart, obj);
      if (obj !== PARSE_FAILED && !isStatusFooterObject(obj) && emit) {
        // No per-event timestamp in Cursor's JSONL — stamp with the drain
        // wall-clock. Combined with byte-offset baselining at attach, this
        // keeps the CodexBridgeQueue freshness gates happy without a real
        // timestamp.
        const ev = eventFromLine(path, lineStart, obj, Date.now(), adoptMode);
        if (ev) events.push(ev);
      }
    }
    segStart = nl + 1;
  }
  return { events, completeEnd: base + segStart, footerRunStart: footerRun.start, tail: data.subarray(segStart) };
}

/** Open `path` read-only without ever blocking, and only if it is a regular
 *  file. O_NONBLOCK keeps a transcript path that is (or was swapped to) a FIFO
 *  from hanging the worker in open(2) waiting for a writer — the bridge attach
 *  and drain run synchronously on the worker's event loop. The type check uses
 *  the OPENED fd, so there is no stat→open replacement window. Returns null
 *  (fd closed) for a FIFO / directory / device; open errors propagate. */
function openRegularFile(path: string, identity?: CursorTranscriptIdentity): { fd: number; size: number } | null {
  if (identity && identity.path !== path) return null;
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (identity ? constants.O_NOFOLLOW : 0));
  let st;
  try { st = fstatSync(fd); } catch (err) { closeSync(fd); throw err; }
  if (!st.isFile() || (identity && (st.dev !== identity.device || st.ino !== identity.inode))) {
    closeSync(fd);
    return null;
  }
  return { fd, size: st.size };
}

/** Increment-read the transcript from `fromOffset`. Same byte-offset contract
 *  as codex-transcript.drainCodexRollout so the worker reuses the same
 *  fs.watch / poll wakeup machinery and the shared CodexBridgeQueue.
 *
 *  Footer invariant: `newOffset` never advances past a trailing run of status
 *  footers (complete lines or a parseable EOF tail). The next turn rewrites
 *  from the footer's start, which is then exactly the committed offset. The
 *  cost is re-reading the ~40-300 byte footer on each poll; it re-parses to
 *  zero events, so nothing duplicates. A message line after the footer ends
 *  the run, so the frontier still only moves forward. */
export function drainCursorTranscript(
  path: string,
  fromOffset: number,
  opts: { adoptMode?: boolean; identity?: CursorTranscriptIdentity; recovery?: boolean } = {},
): CursorDrainResult {
  // Adopt sessions preserve the sentinel as ordinary content (see
  // stripCursorReasoningLeak); the adapter spec and the adopt attach preamble
  // pass adoptMode=true. Spawned sessions default to the sentinel contract.
  const adoptMode = opts.adoptMode === true;
  // Missing / unreadable / not a regular file: keep the offset. Shrunk below
  // it: hold — Cursor's mirror can briefly disappear or shrink while it
  // rewrites, and replaying the full history would pollute attribution state
  // and can wedge a live turn behind old events. Wait for the mirror to grow
  // past the last consumed byte instead. (Because the offset is parked at the
  // footer start, the footer truncation itself lands on size === offset: an
  // idle tick.)
  const unchanged: CursorDrainResult = { events: [], newOffset: fromOffset, pendingTail: '' };
  let file: { fd: number; size: number } | null;
  try { file = openRegularFile(path, opts.identity); } catch { return unchanged; }
  if (!file) return unchanged;
  let data: Buffer;
  try {
    if (file.size <= fromOffset) return unchanged;
    if (opts.recovery && file.size - fromOffset > CURSOR_OPENING_ROW_MAX_BYTES) return unchanged;
    // A short read (the mirror shrank after fstat) yields only the bytes that
    // exist. Read errors propagate.
    const buf = Buffer.alloc(file.size - fromOffset);
    data = buf.subarray(0, readSync(file.fd, buf, 0, buf.length, fromOffset));
  } finally {
    closeSync(file.fd);
  }
  // Line offsets keep synthetic uuids stable across re-drains (message lines
  // are append-only; only the footer moves).
  const scan = scanCursorWindow(path, data, fromOffset, true, adoptMode);
  const { events } = scan;
  let footerRunStart = scan.footerRunStart;
  let newOffset = scan.completeEnd;
  let pendingTail = '';

  // Cursor frequently leaves the final JSON object at EOF without a trailing
  // newline until the next turn mutates the mirror. A complete message tail
  // is consumed now, a complete footer tail joins the footer run, and an
  // unparseable tail is still being written: it stays pending (never
  // committed), so it does not end the run either.
  if (scan.tail.length > 0) {
    const obj = parseJsonBytes(scan.tail);
    if (obj === PARSE_FAILED) {
      pendingTail = scan.tail.toString('utf8');
    } else if (isStatusFooterObject(obj)) {
      footerRunStart ??= scan.completeEnd;
    } else {
      const ev = eventFromLine(path, scan.completeEnd, obj, Date.now(), adoptMode);
      if (!opts.recovery || ev?.kind === 'assistant_final') {
        footerRunStart = undefined;
        if (ev) events.push(ev);
        newOffset = fromOffset + data.length;
      }
    }
  }
  if (footerRunStart !== undefined) {
    newOffset = footerRunStart;
    pendingTail = '';
  }
  return { events, newOffset, pendingTail };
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
  const offsetAtMark = pending[0]?.offsetAtMark;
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
    const userOffset = Number(event.uuid.slice(identity.path.length + 1));
    const owner = pending[next];
    if (wasRetired(event.text)) {
      if (collecting || events.length > 0 || pending.some(mark => mark.matches(event.text))) {
        blockedAt = unfinishedUserOffset ?? userOffset;
        break;
      }
      continue;
    }
    if (!owner || owner.offsetAtMark === undefined || userOffset < owner.offsetAtMark || collecting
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
  let file: { fd: number; size: number } | null;
  try { file = openRegularFile(path, opts.identity); } catch { return undefined; }
  // FIFO / directory / device: no transcript content — the same answer the
  // stat-size baselines give for it (size 0), without blocking in open(2).
  if (!file) return opts.identity ? undefined : { newOffset: 0, pendingTail: '' };
  const { fd, size } = file;
  try {
    if (size === 0) return { newOffset: 0, pendingTail: '' };
    const probeStart = Math.max(0, size - BASELINE_PROBE_BYTES);
    const buf = Buffer.alloc(size - probeStart);
    const data = buf.subarray(0, readSync(fd, buf, 0, buf.length, probeStart));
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
