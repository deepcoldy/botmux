/**
 * v3 dashboard projection: a run dir (journal.ndjson + dag.json) → a read-only
 * `RunView` the dashboard renders as a DAG graph with per-node live/replay
 * terminals.
 *
 * Mirrors `src/workflows/ops-projection.ts` (the v0.2 read-only projection):
 * runId allowlist + path-inside-dir + symlink/realpath containment defense
 * before touching the filesystem, bounded file reads / bounded directory scans,
 * read-only text redaction, and defensive reads (missing/partial/corrupt files
 * degrade gracefully, never throw) so a half-written or malformed run cannot
 * break the dashboard or terminal proxy.
 *
 * Node status comes from `materialize(journal)` (the canonical fold); live
 * terminal info comes from the `nodeSessionReady` event (written mid-run, kept
 * even if the node later fails); edges/goal come from the persisted dag.json.
 */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  type Dirent,
} from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import type { StoredEvent } from './journal.js';
import { materialize, type V3RunSnapshot, type V3RunStatus } from './state.js';
import type { V3NodeStatus } from './orchestrator.js';
import {
  foldV3Revisions,
  readVerifiedV3Revision,
  tryLoadEffectiveV3Dag,
  v3RevisionDigest,
  v3RevisionFilePaths,
  type V3RevisionFileReader,
  type V3RevisionHistory,
  type V3RevisionRecord,
} from './dag-revision.js';
import type { V3Dag } from './dag.js';
import { foldV3NodeInterventions, type V3NodeIntervention } from './interventions.js';
import { v3CheckpointMarkedSince, v3CheckpointSuccesses } from './checkpoint-hold.js';
import { parseDag } from './dag-loader.js';
import { foldV3ExternalAttempts } from './external-attempt-ledger.js';
import { attemptNumber } from './attempt-numbering.js';
import { validateRunEnvelope } from './run-envelope.js';

/** Same allowlist shape as v0.2 ops-projection — validate BEFORE path-joining a
 *  caller-supplied runId, so it can't escape runsDir via traversal. */
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export function isValidRunId(runId: string): boolean {
  return typeof runId === 'string' && RUN_ID_RE.test(runId);
}

/** Allowlist for the gate/wait id (`<instanceId|nodeId>-gate`, e.g. `A#001-gate`).
 *  Same defense as {@link isValidRunId}: a card callback's `waitId` is joined into
 *  `runDir/waits/<waitId>.json`, so it must be validated BEFORE the join or a
 *  `../..` waitId escapes the run dir. Includes `#` for instance-scoped ids; the
 *  nonce check alone is NOT sufficient (it is non-secret and reproducible). */
const WAIT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._#-]{0,127}$/;
export function isValidWaitId(waitId: string): boolean {
  return typeof waitId === 'string' && WAIT_ID_RE.test(waitId);
}

/** Default run root, aligned with cli-run.ts / grill-state.ts. */
export function defaultRunsDir(): string {
  return join(homedir(), '.botmux', 'v3-runs');
}

/** Defensive ceilings for synchronous read-only projection paths. */
const DEFAULT_MAX_JOURNAL_BYTES = 16 * 1024 * 1024; // 16 MiB
const DEFAULT_MAX_META_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB
const DEFAULT_MAX_SCAN_RUNS = 500;
const MAX_SESSION_ID_LEN = 256;
const MAX_PROJECTED_TEXT_LEN = 512;
const MAX_ERROR_TOKEN_LEN = 64;

const TERMINAL_RUN_STATUSES = new Set<V3RunStatus>(['cancelled', 'failed', 'succeeded']);
const TERMINAL_NODE_STATUSES = new Set<V3NodeStatus>([
  'done', 'failed', 'blocked', 'cancelled', 'skipped', 'superseded',
]);

const REDACTED = '[REDACTED]';
const REDACT_OPEN_ID_RE = /(?<![A-Za-z0-9])ou_[A-Za-z0-9]{10,}(?![A-Za-z0-9])/g;
const REDACT_BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const REDACT_SECRET_PREFIX_RE =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g;
const REDACT_KV_SECRET_RE =
  /\b["']?(?:secret[_-]?access[_-]?key|access[_-]?key|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|view[_-]?token|token|secret|password|passwd)["']?\s*[:=]\s*(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s,;"'`]+)/gi;
const REDACT_UNIX_ABS_PATH_RE =
  /(?<![A-Za-z0-9.+?~\/-])\/(?![\/\s])[^\s"'`<>]+/g;
const REDACT_WIN_ABS_PATH_RE = /(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'`<>]+/g;
const REDACT_WIN_UNC_PATH_RE = /\\\\[^\s"'`<>]+/g;
const REDACT_FILE_URI_RE = /\bfile:\/\/[^\s"'`<>]+/gi;
const HTTP_URL_SPAN_SPLIT_RE = /(\bhttps?:\/\/[^\s"'`<>]+|(?<![A-Za-z0-9])\/\/[^\s"'`<>]+)/gi;

function redactHostPaths(text: string): string {
  return text
    .replace(REDACT_FILE_URI_RE, REDACTED)
    .split(HTTP_URL_SPAN_SPLIT_RE)
    .map((part, index) => index % 2 === 1 ? part : part
      .replace(REDACT_UNIX_ABS_PATH_RE, REDACTED)
      .replace(REDACT_WIN_ABS_PATH_RE, REDACTED)
      .replace(REDACT_WIN_UNC_PATH_RE, REDACTED))
    .join('');
}

function redactSensitivePatterns(text: string): string {
  const redacted = text
    .replace(REDACT_BEARER_RE, REDACTED)
    .replace(REDACT_SECRET_PREFIX_RE, REDACTED)
    .replace(REDACT_KV_SECRET_RE, REDACTED)
    .replace(REDACT_OPEN_ID_RE, REDACTED);
  return redactHostPaths(redacted);
}

/** Redact open_ids, credentials, and host absolute paths from free-text fields
 *  projected into read-only views, and bound their length. */
function sanitizeProjectedText(value: unknown, maxLen: number = MAX_PROJECTED_TEXT_LEN): string {
  if (typeof value !== 'string') return '';
  const sanitized = redactSensitivePatterns(value);
  return sanitized.length > maxLen ? sanitized.slice(0, maxLen) : sanitized;
}

/** Normalize and redact untrusted worker-reported error codes/classes to a
 *  bounded single-line token. */
function sanitizeErrorToken(value: unknown, maxLen: number = MAX_ERROR_TOKEN_LEN): string | undefined {
  if (typeof value !== 'string') return undefined;
  const redacted = redactSensitivePatterns(value);
  const singleLine = redacted.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim();
  if (!singleLine) return undefined;
  return singleLine.length > maxLen ? singleLine.slice(0, maxLen) : singleLine;
}

function sanitizeErrorCode(code: unknown): string | undefined {
  return sanitizeErrorToken(code, MAX_ERROR_TOKEN_LEN);
}

function sanitizeErrorClass(cls: unknown): string | undefined {
  return sanitizeErrorToken(cls, MAX_ERROR_TOKEN_LEN);
}

function normalizePositiveLimit(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

function isStrictlyInsideDir(parent: string, child: string): boolean {
  const prefix = parent.endsWith(sep) ? parent : parent + sep;
  return child.startsWith(prefix);
}

interface ContainedRunDir {
  runDir: string;
  realRunDir: string;
}

/** Validate `runId` and verify that `<runsDir>/<runId>` is a real, non-symlink
 *  directory whose canonical path stays strictly inside `realpath(runsDir)`. */
function resolveContainedRunDir(runsDir: string, runId: string): ContainedRunDir | undefined {
  if (!isValidRunId(runId)) return undefined;
  const root = resolve(runsDir);
  const runDir = resolve(root, runId);
  if (!isStrictlyInsideDir(root, runDir)) return undefined;
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(runDir);
  } catch {
    return undefined;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
  let realRoot: string;
  let realRunDir: string;
  try {
    realRoot = realpathSync(root);
    realRunDir = realpathSync(runDir);
  } catch {
    return undefined;
  }
  if (!isStrictlyInsideDir(realRoot, realRunDir)) return undefined;
  return { runDir, realRunDir };
}

/** Resolve a directly-passed runDir to its canonical path if it is a real,
 *  non-symlink directory. Missing directories return undefined for sparse views. */
function resolveDirectRealRunDir(runDir: string): string | undefined {
  try {
    const st = lstatSync(runDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
    return realpathSync(runDir);
  } catch {
    return undefined;
  }
}

interface OpenRegularFile {
  fd: number;
  size: number;
}

/** Open the exact inode approved by lstat/realpath, never a path substitute.
 * O_NONBLOCK prevents a race-swapped FIFO from hanging the synchronous reader;
 * O_NOFOLLOW plus dev/ino closes the lstat→open substitution window. */
function openRegularFilePinned(
  filePath: string,
  maxBytes: number | undefined,
  realRootDir?: string,
): OpenRegularFile | undefined {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(filePath);
  } catch {
    return undefined;
  }
  if (
    st.isSymbolicLink() ||
    !st.isFile() ||
    (maxBytes !== undefined && st.size > maxBytes)
  ) return undefined;
  if (realRootDir !== undefined) {
    let realPath: string;
    try {
      realPath = realpathSync(filePath);
    } catch {
      return undefined;
    }
    if (!isStrictlyInsideDir(realRootDir, realPath)) return undefined;
  }

  let fd: number | undefined;
  let keepOpen = false;
  try {
    fd = openSync(
      filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const fst = fstatSync(fd);
    if (
      !fst.isFile() ||
      fst.dev !== st.dev ||
      fst.ino !== st.ino ||
      (maxBytes !== undefined && fst.size > maxBytes)
    ) return undefined;
    keepOpen = true;
    return { fd, size: fst.size };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined && !keepOpen) {
      try {
        closeSync(fd);
      } catch { /* ignore */ }
    }
  }
}

/** Verify a path is a non-symlink regular file within `maxBytes` and (when
 *  given) strictly inside `realRootDir`, then read the pinned fd with a hard
 *  byte ceiling. Returns undefined on any violation or I/O error. */
function safeReadFileBounded(
  filePath: string,
  maxBytes: number,
  realRootDir?: string,
): Buffer | undefined {
  const opened = openRegularFilePinned(filePath, maxBytes, realRootDir);
  if (!opened) return undefined;
  const { fd } = opened;
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    const bufSize = Math.min(Math.max(opened.size, 1), 65_536);
    const buf = Buffer.allocUnsafe(bufSize);
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return undefined;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  } catch {
    return undefined;
  } finally {
    try {
      closeSync(fd);
    } catch { /* ignore */ }
  }
}

/** Parse NDJSON bytes with the same torn-final-line rule as `readJournal`,
 *  while rejecting mid-file syntax corruption (`undefined`) and dropping
 *  non-object/type-less JSON records so malformed entries cannot throw downstream. */
function parseJournalBuffer(raw: Buffer): StoredEvent[] | undefined {
  const text = raw.toString('utf-8');
  const lines = text.split('\n');
  const out: StoredEvent[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      if (i === lines.length - 1 && !text.endsWith('\n')) break;
      return undefined;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const candidate = parsed as { type?: unknown };
    if (typeof candidate.type !== 'string' || candidate.type.length === 0) continue;
    out.push(parsed as StoredEvent);
  }
  return out;
}

function readJournalBounded(
  journalPath: string,
  maxBytes: number,
  realRunDir?: string,
): StoredEvent[] | undefined {
  const raw = safeReadFileBounded(journalPath, maxBytes, realRunDir);
  if (!raw) return undefined;
  return parseJournalBuffer(raw);
}

function safeMaterialize(events: StoredEvent[]): V3RunSnapshot {
  try {
    return materialize(events);
  } catch {
    return materialize([]);
  }
}

export interface WebTerminalView {
  sessionId: string;
  webPort?: number;
  // NO `token` — the dashboard view is READ-ONLY; the write token is never
  // exposed through the read API (codex security review 2026-06-02).  A live
  // view connects read-only to `http://<host>:<webPort>/`.
  /** `live` while the node's work worker is in flight; `closed` once the node
   *  reached a terminal verdict (then replay via the pty-log endpoint). */
  status: 'live' | 'closed';
}

export interface RunNodeView {
  id: string;
  status: V3NodeStatus;
  /** Upstream node ids (graph edges) — from the persisted dag.json. */
  depends: string[];
  goal?: string;
  attemptId?: string;
  /** Present once the node's worker reported `nodeSessionReady`. */
  webTerminal?: WebTerminalView;
  /** Whether a raw PTY log exists for replay.  The absolute path is NOT exposed
   *  to the frontend (codex review) — a replay endpoint locates it server-side
   *  via `openPtyLogFor(runsDir, runId, nodeId)`. */
  hasPtyLog: boolean;
  /** Whether the node produced a manifest (i.e. succeeded with a recorded
   *  manifest).  The raw fs path is NOT exposed — same rationale as `hasPtyLog`:
   *  `GET /api/v3/runs/:id` is link-shareable public-read, so a public reader
   *  must never see absolute `/root/.botmux/...` paths (codex security review
   *  2026-06-02).  A download, if ever needed, goes through a cookie-auth
   *  endpoint that locates the file server-side via runId/nodeId. */
  hasManifest: boolean;
  /** For blocked/failed nodes: the coarse error class + the node's
   *  self-reported `manifest.error.code` (e.g. AUTH_REQUIRED).  The free-text
   *  `message` is deliberately NOT projected — it can quote validator problems
   *  containing absolute paths, and this view is link-shareable public-read. */
  errorClass?: string;
  errorCode?: string;
  /** True for composite loop nodes (from dag.json). */
  isLoop?: boolean;
  /** Composite loop progress (loop nodes only, once started).  `lastDecision`
   *  is the coarse enum; the free-text decision `detail` is deliberately NOT
   *  projected (it can quote agent-written result strings) — same public-read
   *  rationale as `message`. */
  loopState?: {
    iteration: number;
    maxIterations?: number;
    granted: number;
    lastDecision?: 'exit' | 'continue' | 'exhausted';
    /** Per-iteration verdict history (enum ONLY — same no-detail rationale).
     *  Lets the dashboard draw an honest round timeline instead of guessing
     *  past verdicts from `lastDecision`. */
    decisions: Array<{ iteration: number; decision: 'exit' | 'continue' | 'exhausted' }>;
    /** Body template shape (authored ids + body-internal depends) — the
     *  dashboard lays every round's mini-dag on this skeleton, so a round
     *  whose later nodes have not dispatched yet still shows its full shape
     *  (undispatched slots render as pending ghosts). */
    bodyTemplate: Array<{ id: string; depends: string[] }>;
  };
  /** For loop BODY INSTANCE nodes (`repairLoop.i001.code`): the structured
   *  membership ref from the dispatch event.  The id stays opaque — group by
   *  THIS, never parse the id string. */
  loop?: { loopId: string; iteration: number; bodyNodeId: string };
  /** Who executes this node. Goal / loop-body nodes resolve through the run's
   *  frozen `bots.snapshot.json` (selector → snapshot); only display-safe
   *  identity fields are projected — never workingDir, sandbox, env, or
   *  wrapper settings. Absent for host nodes and loop containers. */
  bot?: RunNodeBotView;
  /** Host nodes only: the trusted executor that performs the side effect. */
  host?: { executor: string };
  /** Epoch ms when the CURRENT attempt was dispatched (journal `ts`). */
  startedAt?: number;
  /** Epoch ms when the node reached its current terminal-ish state (done /
   *  failed / blocked / cancelled / skipped / superseded). Absent while the
   *  node is pending, waiting on a gate, or running. */
  endedAt?: number;
  /** Epoch ms when the currently pending human gate was dispatched. */
  gateSince?: number;
  /** Every work attempt of this node (all instances), oldest first. Enum and
   *  timestamps only — the free-text failure message is never projected. */
  attempts: RunAttemptView[];
  /** Runtime flow revisions (design §13.7): `added` / `changed` relative to
   *  the approved flow. Absent for an unchanged node or a never-edited run. */
  revisionMark?: 'added' | 'changed';
  /** What the pending (unconfirmed) proposal would do to this node. The
   *  dashboard draws these dashed. `add` nodes exist only in the proposal. */
  pendingChange?: 'add' | 'remove' | 'change';
  /** The main bot's automatic retries / reassignments / re-runs of this node
   *  and every hand-over to a human, oldest first (design §13.6). Roles and
   *  the reasons as given only — never an open_id. Absent when none. */
  interventions?: RunNodeInterventionView[];
  /** A completed checkpoint node of a bot-executed run (design §13.6):
   *  `holding` — its dependants wait for the main bot; `reviewed` — the main
   *  bot's turn ended and they went on; `notReviewed` — they went on without
   *  that review (the wake could not be delivered, or the wait timed out). */
  checkpoint?: 'holding' | 'reviewed' | 'notReviewed';
  /** Checkpoint nodes this not-yet-started node waits behind. */
  waitingOnCheckpoint?: string[];
  /** Design §5.1: set only for a top-level goal node of the effective flow
   *  placed in the main topic (absent = a node topic, or not a goal node). */
  placement?: 'main';
  /** Bot-executed runs (§5.5): the node's latest handoff — where it went, when,
   *  and for the main topic the handoff card's title to find it there by (no
   *  stable AppLink to a single message exists). Absent before a handoff. */
  handoff?: { placement: 'topic' | 'main'; at?: number; title?: string; queued?: true };
}

export interface RunNodeInterventionView {
  kind: 'retry' | 'reassign' | 'rerun' | 'handedToHuman';
  by: 'mainBot' | 'initiator' | 'other';
  reason: string;
  at: number;
  attemptId?: string;
}

export interface RunRevisionEntryView {
  revision: number;
  state: 'applied' | 'pending' | 'rejected';
  /** Generated count summary only (the free-text note is not projected). */
  summary: string;
  /** Who made it, as a role (open_ids are not projected). */
  by: 'mainBot' | 'initiator' | 'other';
  at: number;
  /** Went through the initiator's confirmation card. */
  confirmed: boolean;
  rejectedReason?: 'rejected' | 'stale' | 'superseded' | 'runEnded';
  /** `by: 'mainBot'` only: why the main bot made it (design §13.6). */
  reason?: string;
}

export interface RunRevisionView {
  /** Effective revision (1 = the approved flow). */
  current: number;
  history: RunRevisionEntryView[];
  pending?: { revision: number; summary: string };
  /** A revision file failed its digest check: the graph shows the last
   *  verifiable flow and the runtime fails closed. */
  integrityError?: boolean;
}

export interface RunNodeBotView {
  /** The DAG selector as authored (`larkAppId` or bot name); absent = run default. */
  selector?: string;
  larkAppId?: string;
  /** Live / persisted Feishu display name, when the host can resolve it. */
  name?: string;
  cliId?: string;
  model?: string;
}

export type RunAttemptOutcome =
  | 'succeeded'
  | 'failed'
  | 'blocked'
  | 'cancelled'
  | 'interrupted'
  | 'superseded';

export interface RunAttemptView {
  attemptId: string;
  instanceId?: string;
  startedAt: number;
  endedAt?: number;
  outcome?: RunAttemptOutcome;
  errorCode?: string;
}

export interface RunView {
  runId: string;
  runStatus: V3RunStatus;
  failedNodeId?: string;
  blockedNodeId?: string;
  nodes: RunNodeView[];
  /** Present once the run's flow was edited or an edit was proposed. */
  revision?: RunRevisionView;
  /** Server clock (epoch ms) when this view was projected. Clients compute
   *  live elapsed time against this instead of their own clock, so a skewed
   *  browser clock can't show negative or inflated durations. */
  generatedAt: number;
}

export interface ProjectRunOptions {
  /** Resolve a Feishu display name for a bot app id (live registry first,
   *  persisted bots-info second). Optional: names are cosmetic. */
  botName?: (larkAppId: string) => string | undefined;
  /** Injectable clock for `generatedAt`. */
  now?: () => number;
  /** Override max bytes read for `journal.ndjson` (defaults to 16 MiB). */
  maxJournalBytes?: number;
  /** Override max bytes read for metadata files (`dag.json`, etc., defaults to 2 MiB). */
  maxMetaFileBytes?: number;
}

export interface ListRunsOptions {
  /** Maximum number of valid run directories inspected, newest-first (defaults to 500). */
  maxScanRuns?: number;
  /** Override max bytes read for `journal.ndjson` (defaults to 16 MiB). */
  maxJournalBytes?: number;
  /** Override max bytes read for metadata files (defaults to 2 MiB). */
  maxMetaFileBytes?: number;
}

export interface LiveTerminalLookupOptions {
  /** Maximum number of valid run directories inspected, newest-first (defaults to 500). */
  maxScanRuns?: number;
  /** Override max bytes read for `journal.ndjson` (defaults to 16 MiB). */
  maxJournalBytes?: number;
}

interface DagNodeLite {
  id: string;
  /** Canonical JSON of the authored node — compares revisions. */
  signature: string;
  depends: string[];
  goal?: string;
  isLoop?: boolean;
  /** Host nodes only. */
  executor?: string;
  /** Authored bot selector (goal / loop nodes). */
  bot?: string;
  /** Goal nodes placed in the main topic (§5.1). */
  placement?: 'main';
  maxIterations?: number;
  /** Loop nodes only: body template — body-INTERNAL depends + goal per body
   *  node id.  Used to give body instances their real intra-round edges (the
   *  dashboard draws each round as a mini-dag, not a flat chip row). */
  body?: Map<string, { depends: string[]; goal?: string; bot?: string }>;
}

/** Flatten a persisted depends entry to its source nodeId for display.
 *  runDirs persist the NORMALIZED dag (edge-activation design §1.1), so
 *  entries are `{ from, when? }` objects in new runs and plain strings in
 *  pre-edge-activation runDirs — the projection accepts both. */
function dependsToIds(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((d) => (typeof d === 'string' ? d : String((d as { from?: unknown } | null)?.from ?? '')))
    .filter((s) => s.length > 0);
}

function readDagNodes(
  runDir: string,
  maxMetaFileBytes: number,
  realRunDir?: string,
): DagNodeLite[] {
  return readDagNodesFrom(join(runDir, 'dag.json'), undefined, maxMetaFileBytes, realRunDir);
}

/** Read a DAG file's nodes; with `expectedSha256` the exact bytes must match
 *  (revision files are pinned by the journal). Empty array on any mismatch. */
function readDagNodesFrom(
  p: string,
  expectedSha256?: string,
  maxMetaFileBytes: number = DEFAULT_MAX_META_FILE_BYTES,
  realRunDir?: string,
): DagNodeLite[] {
  const bytes = safeReadFileBounded(p, maxMetaFileBytes, realRunDir);
  if (!bytes) return [];
  try {
    if (expectedSha256 !== undefined && v3RevisionDigest(bytes) !== expectedSha256) return [];
    const dag = JSON.parse(bytes.toString('utf-8')) as { nodes?: unknown };
    if (!dag || typeof dag !== 'object' || !Array.isArray(dag.nodes)) return [];
    const out: DagNodeLite[] = [];
    for (const raw of dag.nodes) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const n = raw as {
        id?: unknown; depends?: unknown; goal?: unknown; type?: unknown; maxIterations?: unknown;
        body?: unknown; bot?: unknown; executor?: unknown; placement?: unknown;
      };
      if (n.id === undefined || n.id === null) continue;
      let body: DagNodeLite['body'];
      const bodyNodes = (n.body as { nodes?: unknown } | undefined)?.nodes;
      if (n.type === 'loop' && Array.isArray(bodyNodes)) {
        body = new Map();
        for (const b of bodyNodes) {
          if (!b || typeof b !== 'object' || Array.isArray(b)) continue;
          const bn = b as { id?: unknown; depends?: unknown; goal?: unknown; bot?: unknown };
          if (bn.id === undefined || bn.id === null) continue;
          body.set(String(bn.id), {
            depends: dependsToIds(bn.depends),
            goal: typeof bn.goal === 'string' ? bn.goal : undefined,
            bot: typeof bn.bot === 'string' ? bn.bot : undefined,
          });
        }
      }
      out.push({
        id: String(n.id),
        signature: JSON.stringify(raw),
        depends: dependsToIds(n.depends),
        goal: typeof n.goal === 'string' ? n.goal : undefined,
        isLoop: n.type === 'loop' || undefined,
        executor: n.type === 'host' && typeof n.executor === 'string' ? n.executor : undefined,
        bot: typeof n.bot === 'string' ? n.bot : undefined,
        ...(n.type === 'goal' && n.placement === 'main' ? { placement: 'main' as const } : {}),
        maxIterations: typeof n.maxIterations === 'number' ? n.maxIterations : undefined,
        body,
      });
    }
    return out;
  } catch {
    return [];
  }
}

function boundedRevisionReader(
  runDir: string,
  maxMetaFileBytes: number,
  realRunDir?: string,
): V3RevisionFileReader {
  return (path) => {
    const bytes = safeReadFileBounded(path, maxMetaFileBytes, realRunDir);
    if (!bytes) throw new Error('revision file failed bounded containment read');
    return bytes;
  };
}

function readAuthorizedDag(
  runDir: string,
  maxMetaFileBytes: number,
  realRunDir?: string,
): V3Dag | undefined {
  const dagPath = join(runDir, 'dag.json');
  const bytes = safeReadFileBounded(dagPath, maxMetaFileBytes, realRunDir);
  if (!bytes) return undefined;
  try {
    return parseDag(bytes.toString('utf-8'), dagPath);
  } catch {
    return undefined;
  }
}

/** Runtime-equivalent artifact verification plus the raw node shape needed for
 * revision signatures. DAG, patch, and optional bots must all pass together. */
function readVerifiedRevisionProjection(
  runDir: string,
  record: Pick<V3RevisionRecord, 'revision' | 'sha256' | 'patchSha256' | 'botsSha256'>,
  authorizedDag: V3Dag,
  maxMetaFileBytes: number,
  realRunDir?: string,
) {
  try {
    const verified = readVerifiedV3Revision(
      runDir,
      record,
      authorizedDag,
      boundedRevisionReader(runDir, maxMetaFileBytes, realRunDir),
    );
    const nodes = readDagNodesFrom(
      v3RevisionFilePaths(runDir, record.revision).dag,
      record.sha256,
      maxMetaFileBytes,
      realRunDir,
    );
    if (nodes.length === 0) return undefined;
    return { nodes, bots: verified.bots };
  } catch {
    return undefined;
  }
}

/** Display-safe slice of `bots.snapshot.json` (selector → snapshot). Only the
 *  identity fields the dashboard shows are kept; everything else in a frozen
 *  snapshot (workingDir, sandbox paths, env policy, wrapper) stays on disk. */
function readBotSnapshots(
  runDir: string,
  maxMetaFileBytes: number,
  realRunDir?: string,
): Map<string, Omit<RunNodeBotView, 'selector' | 'name'>> {
  const out = new Map<string, Omit<RunNodeBotView, 'selector' | 'name'>>();
  const bytes = safeReadFileBounded(join(runDir, 'bots.snapshot.json'), maxMetaFileBytes, realRunDir);
  if (!bytes) return out;
  try {
    const raw = JSON.parse(bytes.toString('utf-8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [selector, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const snap = value as { larkAppId?: unknown; cliId?: unknown; model?: unknown };
      out.set(selector, {
        ...(typeof snap.larkAppId === 'string' ? { larkAppId: snap.larkAppId } : {}),
        ...(typeof snap.cliId === 'string' ? { cliId: snap.cliId } : {}),
        ...(typeof snap.model === 'string' && snap.model ? { model: snap.model } : {}),
      });
    }
  } catch {
    /* defensive read — a half-written snapshot just loses the bot column */
  }
  return out;
}

/** Newest of the given journal stamps (undefined entries ignored). */
function latestStamp(stamps: Array<number | undefined>): number | undefined {
  return stamps.reduce<number | undefined>(
    (latest, ts) => (ts === undefined || (latest !== undefined && ts < latest) ? latest : ts),
    undefined,
  );
}

type SessionReadyEvent = Extract<StoredEvent, { type: 'nodeSessionReady' }>;

/** A run has only one projected terminal/log slot per node. Keep a ready event
 * only when it belongs to the effective instance and its latest attempt. Some
 * legacy journals have ready events without any dispatch identity; preserve
 * their historical replay behavior because there is no current attempt to
 * compare against. */
function isCurrentSessionReady(event: SessionReadyEvent, snapshot: V3RunSnapshot): boolean {
  const nodeState = snapshot.nodes.get(event.nodeId);
  const currentAttempt = snapshot.attempts.get(event.instanceId ?? event.nodeId);
  if (!nodeState && currentAttempt === undefined) return true;
  const effectiveInstanceMatches = event.instanceId
    ? nodeState?.effectiveInstanceId === event.instanceId
    : nodeState?.effectiveInstanceId === undefined;
  return effectiveInstanceMatches &&
    (currentAttempt === undefined || currentAttempt === event.attemptId);
}

function displayLoopRef(value: unknown): NonNullable<RunNodeView['loop']> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as { loopId?: unknown; iteration?: unknown; bodyNodeId?: unknown };
  if (
    typeof raw.loopId !== 'string' || !raw.loopId ||
    typeof raw.bodyNodeId !== 'string' || !raw.bodyNodeId ||
    typeof raw.iteration !== 'number' || !Number.isFinite(raw.iteration)
  ) return undefined;
  return { loopId: raw.loopId, iteration: raw.iteration, bodyNodeId: raw.bodyNodeId };
}

interface ProjectedSessionReady {
  eventIndex: number;
  instanceId?: string;
  attemptId?: string;
  sessionId?: string;
  webPort?: number;
  /** Internal live-proxy capability only; never copied into RunView. */
  viewToken?: string;
  ptyLogPath?: string;
}

/** Shared ready fold for public projection, replay, and the central live proxy.
 * It mirrors the durable cancellation cut and stale-instance fences, then uses
 * the final snapshot to select only each node's current attempt. */
function foldProjectedSessionReadies(
  events: StoredEvent[],
  snapshot: V3RunSnapshot,
): Map<string, ProjectedSessionReady> {
  const out = new Map<string, ProjectedSessionReady>();
  const cancelRequestIndex = snapshot.cancelRequestId === undefined
    ? -1
    : events.findIndex((event) =>
      event?.type === 'runCancelRequested' && event.cancelRequestId === snapshot.cancelRequestId);
  const cancelledAttempts = new Map<string, string | undefined>();
  const supersededInstances = new Set<string>();
  const regateInstances = new Set<string>();
  const cancelledCovers = (key: string, attemptId?: string): boolean => {
    if (!cancelledAttempts.has(key)) return false;
    const cancelledAttemptId = cancelledAttempts.get(key);
    return cancelledAttemptId === undefined || cancelledAttemptId === attemptId;
  };
  const isStale = (nodeId: string, instanceId?: string, attemptId?: string): boolean =>
    Boolean(instanceId && supersededInstances.has(instanceId)) ||
    cancelledCovers(instanceId ?? nodeId, attemptId);

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (!event || typeof event !== 'object') continue;
    if (
      cancelRequestIndex >= 0 &&
      index > cancelRequestIndex &&
      event.type !== 'runCancelRequested' &&
      event.type !== 'nodeCancelled' &&
      event.type !== 'nodeAttemptDrained' &&
      event.type !== 'hostEffectUncertain' &&
      event.type !== 'hostEffectRetryDeferred' &&
      event.type !== 'runCancelled'
    ) continue;
    try {
      if (event.type === 'nodeCancelled') {
        if (typeof event.nodeId === 'string') {
          cancelledAttempts.set(event.instanceId ?? event.nodeId, event.attemptId);
        }
      } else if (event.type === 'nodeInstanceSuperseded') {
        if (typeof event.instanceId === 'string') supersededInstances.add(event.instanceId);
      } else if (event.type === 'nodeRetryRequested') {
        if (typeof event.instanceId === 'string' && regateInstances.has(event.instanceId)) {
          regateInstances.delete(event.instanceId);
          supersededInstances.add(event.instanceId);
        }
      } else if (event.type === 'dagRevised') {
        const effects = event.effects;
        if (effects && typeof effects === 'object') {
          for (const item of Array.isArray(effects.supersede) ? effects.supersede : []) {
            if (item && typeof item === 'object' && typeof item.instanceId === 'string') {
              supersededInstances.add(item.instanceId);
            }
          }
          for (const item of Array.isArray(effects.cancel) ? effects.cancel : []) {
            if (!item || typeof item !== 'object' || typeof item.nodeId !== 'string') continue;
            cancelledAttempts.set(
              typeof item.instanceId === 'string' ? item.instanceId : item.nodeId,
              typeof item.attemptId === 'string' ? item.attemptId : undefined,
            );
          }
          for (const item of Array.isArray(effects.regate) ? effects.regate : []) {
            if (item && typeof item === 'object' && typeof item.instanceId === 'string') {
              regateInstances.add(item.instanceId);
            }
          }
        }
      } else if (event.type === 'nodeSessionReady') {
        if (
          typeof event.nodeId !== 'string' ||
          isStale(event.nodeId, event.instanceId, event.attemptId) ||
          !isCurrentSessionReady(event, snapshot)
        ) continue;
        const info = event.sessionInfo;
        const rawSessionId = info && typeof info === 'object' && typeof info.sessionId === 'string'
          ? info.sessionId.trim()
          : '';
        const sessionId = rawSessionId.length <= MAX_SESSION_ID_LEN ? rawSessionId : '';
        const rawPort = info && typeof info === 'object' ? info.webPort : undefined;
        const webPort = typeof rawPort === 'number' && Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65_535
          ? rawPort
          : undefined;
        const viewToken = info && typeof info === 'object' && typeof info.viewToken === 'string' && info.viewToken
          ? info.viewToken
          : undefined;
        const ptyLogPath = typeof event.ptyLogPath === 'string' && event.ptyLogPath.length > 0 &&
          !event.ptyLogPath.includes('\0')
          ? event.ptyLogPath
          : undefined;
        if (!sessionId && !ptyLogPath) continue;
        out.set(event.nodeId, {
          eventIndex: index,
          ...(typeof event.instanceId === 'string' ? { instanceId: event.instanceId } : {}),
          ...(typeof event.attemptId === 'string' ? { attemptId: event.attemptId } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(webPort !== undefined ? { webPort } : {}),
          ...(viewToken ? { viewToken } : {}),
          ...(ptyLogPath ? { ptyLogPath } : {}),
        });
      }
    } catch {
      /* isolate malformed records just like the main projection fold */
    }
  }
  return out;
}

/**
 * Project an already-resolved run dir into a `RunView`.  Read-only + defensive:
 * a missing journal / dag still yields a (possibly sparse) view rather than
 * throwing — the dashboard polls this while a run is mid-flight.
 */
export function projectRun(runId: string, runDir: string, opts: ProjectRunOptions = {}): RunView {
  const maxJournalBytes = normalizePositiveLimit(opts.maxJournalBytes, DEFAULT_MAX_JOURNAL_BYTES);
  const maxMetaFileBytes = normalizePositiveLimit(opts.maxMetaFileBytes, DEFAULT_MAX_META_FILE_BYTES);
  const realRunDir = resolveDirectRealRunDir(runDir);
  if (!realRunDir) {
    return {
      runId,
      runStatus: 'running',
      nodes: [],
      generatedAt: (opts.now ?? Date.now)(),
    };
  }

  const journalPath = join(runDir, 'journal.ndjson');
  // readJournal is fail-loud on mid-file corruption (hardening #11) for the
  // RUNTIME paths, but projectRun is the read-only dashboard projection and is
  // contractually defensive (see above): degrade to a sparse view instead of
  // throwing, so one corrupt or oversized journal can't 500 the whole runs list
  // or its own detail page. The runtime (decision-making) callers still get the throw.
  const events: StoredEvent[] = readJournalBounded(journalPath, maxJournalBytes, realRunDir) ?? [];
  const snap = safeMaterialize(events);
  const approvedNodes = readDagNodes(runDir, maxMetaFileBytes, realRunDir);
  const botSnapshots = readBotSnapshots(runDir, maxMetaFileBytes, realRunDir);
  const initiatorOpenId = readInitiatorOpenId(runDir, maxMetaFileBytes, realRunDir);
  const revisions = projectRevisions(
    runDir,
    events,
    approvedNodes,
    botSnapshots,
    initiatorOpenId,
    maxMetaFileBytes,
    realRunDir,
  );
  let interventions: Map<string, V3NodeIntervention[]>;
  try {
    interventions = foldV3NodeInterventions(events, initiatorOpenId);
  } catch {
    interventions = new Map();
  }
  const botExecuted = isBotExecutedRunDir(runDir, events, maxMetaFileBytes, realRunDir);
  const checkpoints = botExecuted
    ? projectCheckpoints(runDir, events, maxMetaFileBytes, realRunDir)
    : undefined;
  const handoffs = botExecuted
    ? projectHandoffs(runDir, events, maxMetaFileBytes, realRunDir)
    : undefined;
  const dagNodes = revisions?.effectiveNodes ?? approvedNodes;

  const sessions = foldProjectedSessionReadies(events, snap);
  const manifests = new Map<string, string>();
  const errors = new Map<string, { errorClass?: string; errorCode?: string }>();
  const loopRefs = new Map<string, { loopId: string; iteration: number; bodyNodeId: string }>();
  const loopDecisions = new Map<string, Array<{ iteration: number; decision: 'exit' | 'continue' | 'exhausted' }>>();
  // Timing: every attempt keyed by its globally-unique attemptId, plus the
  // node-level gate / skip timestamps. All values are journal `ts` stamps.
  const attemptsByNode = new Map<string, RunAttemptView[]>();
  const attemptById = new Map<string, RunAttemptView>();
  const pendingGateSince = new Map<string, number>();
  const skippedAt = new Map<string, number>();
  const cancelledAt = new Map<string, number>();
  const supersededAt = new Map<string, number>();
  // Node-level terminal stamps (any attempt). Loop containers have no attempt
  // of their own: they start at `loopStarted` and seal with a nodeSucceeded /
  // nodeFailed / nodeBlocked on the loop id.
  const terminalAt = new Map<string, number>();
  const loopStartedAt = new Map<string, number>();
  // Blocked states reached WITHOUT a nodeBlocked event on the node id:
  //  - loop `exhausted` decision blocks the LOOP container (materialize folds
  //    the decision; only runBlocked follows, no nodeBlocked on the loop id);
  //  - hostEffectUncertain blocks a host node directly.
  // Both still need a "blocked since" stamp for the waiting-time display.
  const blockedAt = new Map<string, number>();
  // waitId of the gate currently marking each node gateWaiting, so a stale
  // resolution for an old instance's wait (a revisit refreshes the gate under
  // a new waitId) cannot clear the NEW gate's pending timestamp. Mirrors
  // materialize's first-wins-per-waitId rule.
  const pendingGateWait = new Map<string, string>();
  const voidedWaitIds = new Set<string>();
  // Instance ids materialize FROZEN as superseded: their late settle events are
  // ignored by the canonical fold, so they must not stamp the node either.
  const supersededInstances = new Set<string>();
  const regateInstances = new Set<string>();
  // Mirror materialize's cancelledAttempts + durable cancelRequestId journal cut
  // so late post-cancel or cancelled-attempt settles cannot pollute manifests,
  // errors, attempts, or timestamps.
  const cancelledAttempts = new Map<string, string | undefined>();
  const cancelledCovers = (key: string, attemptId?: string): boolean => {
    if (!cancelledAttempts.has(key)) return false;
    const cancelledAttemptId = cancelledAttempts.get(key);
    return cancelledAttemptId === undefined || cancelledAttemptId === attemptId;
  };
  const isStaleSettle = (
    nodeId: string,
    instanceId: string | undefined,
    attemptId: string | undefined,
  ): boolean => {
    if (instanceId && supersededInstances.has(instanceId)) return true;
    if (cancelledCovers(instanceId ?? nodeId, attemptId)) return true;
    return false;
  };
  let cancelRequestId: string | undefined;
  let projectedRunStatus: V3RunStatus = 'running';

  const endAttempt = (
    attemptId: string | undefined,
    ts: number,
    outcome: RunAttemptOutcome,
    errorCode?: string,
  ): void => {
    if (!attemptId) return;
    const attempt = attemptById.get(attemptId);
    if (!attempt || attempt.endedAt !== undefined) return;
    attempt.endedAt = ts;
    attempt.outcome = outcome;
    const safeCode = sanitizeErrorCode(errorCode);
    if (safeCode) attempt.errorCode = safeCode;
  };
  const beginAttempt = (
    nodeId: string,
    attemptId: string,
    ts: number,
    instanceId?: string,
  ): void => {
    if (!nodeId || !attemptId || attemptById.has(attemptId)) return;
    const attempt: RunAttemptView = {
      attemptId,
      ...(instanceId ? { instanceId } : {}),
      startedAt: ts,
    };
    attemptById.set(attemptId, attempt);
    (attemptsByNode.get(nodeId) ?? attemptsByNode.set(nodeId, []).get(nodeId)!).push(attempt);
  };
  const supersedeInstanceInView = (
    nodeId: string,
    instanceId: string,
    ts: number,
    waitId?: string,
  ): void => {
    supersededInstances.add(instanceId);
    for (const attempt of attemptsByNode.get(nodeId) ?? []) {
      if (attempt.instanceId === instanceId) endAttempt(attempt.attemptId, ts, 'superseded');
    }
    supersededAt.set(nodeId, ts);
    errors.delete(nodeId);
    if (waitId) {
      voidedWaitIds.add(waitId);
      if (pendingGateWait.get(nodeId) === waitId) {
        pendingGateSince.delete(nodeId);
        pendingGateWait.delete(nodeId);
      }
    }
  };

  for (const e of events) {
    try {
      if (!e || typeof e !== 'object') continue;
      // Durable cancel cut (mirrors state.ts:materialize): once a non-terminal
      // runCancelRequested lands, only cancellation convergence events may
      // mutate the projected view.
      if (
        cancelRequestId !== undefined &&
        e.type !== 'runCancelRequested' &&
        e.type !== 'nodeCancelled' &&
        e.type !== 'nodeAttemptDrained' &&
        e.type !== 'hostEffectUncertain' &&
        e.type !== 'hostEffectRetryDeferred' &&
        e.type !== 'runCancelled'
      ) continue;

      const ts = typeof e.ts === 'number' ? e.ts : 0;

      if (e.type === 'runStarted') {
        projectedRunStatus = 'running';
      } else if (e.type === 'runSucceeded') {
        projectedRunStatus = 'succeeded';
      } else if (e.type === 'runFailed') {
        projectedRunStatus = 'failed';
      } else if (e.type === 'runBlocked') {
        projectedRunStatus = 'blocked';
      } else if (e.type === 'runCancelRequested') {
        if (
          cancelRequestId === undefined &&
          !TERMINAL_RUN_STATUSES.has(projectedRunStatus) &&
          typeof e.cancelRequestId === 'string' &&
          e.cancelRequestId.length > 0
        ) {
          cancelRequestId = e.cancelRequestId;
          projectedRunStatus = 'cancelling';
        }
      } else if (e.type === 'runCancelled') {
        if (cancelRequestId !== undefined && e.cancelRequestId === cancelRequestId) {
          projectedRunStatus = 'cancelled';
        }
      } else if (e.type === 'nodeDispatched') {
        if (typeof e.nodeId === 'string' && typeof e.attemptId === 'string') {
          if (!isStaleSettle(e.nodeId, e.instanceId, e.attemptId)) {
            // Worker (goal) attempts start at dispatch.
            beginAttempt(e.nodeId, e.attemptId, ts, e.instanceId);
          }
          const loopRef = displayLoopRef(e.loop);
          if (loopRef) loopRefs.set(e.nodeId, loopRef);
        }
      } else if (e.type === 'hostEffectIntent') {
        // Host nodes never emit nodeDispatched: the approved effect INTENT is
        // where the provider call actually starts, so it opens the attempt row.
        if (
          typeof e.nodeId === 'string' &&
          typeof e.attemptId === 'string' &&
          !isStaleSettle(e.nodeId, e.instanceId, e.attemptId)
        ) {
          beginAttempt(e.nodeId, e.attemptId, ts, e.instanceId);
        }
      } else if (e.type === 'nodeSucceeded') {
        if (typeof e.nodeId === 'string' && !isStaleSettle(e.nodeId, e.instanceId, e.attemptId)) {
          endAttempt(e.attemptId, ts, 'succeeded');
          terminalAt.set(e.nodeId, ts);
          if (typeof e.manifestPath === 'string' && e.manifestPath.length > 0) {
            manifests.set(e.nodeId, e.manifestPath);
          }
          errors.delete(e.nodeId); // a later successful attempt clears the error
        }
      } else if (e.type === 'nodeFailed') {
        if (typeof e.nodeId === 'string' && !isStaleSettle(e.nodeId, e.instanceId, e.attemptId)) {
          const safeClass = sanitizeErrorClass(e.errorClass);
          const safeCode = sanitizeErrorCode(e.errorCode);
          endAttempt(e.attemptId, ts, 'failed', safeCode);
          terminalAt.set(e.nodeId, ts);
          errors.set(e.nodeId, {
            ...(safeClass ? { errorClass: safeClass } : {}),
            ...(safeCode ? { errorCode: safeCode } : {}),
          });
        }
      } else if (e.type === 'nodeBlocked') {
        if (typeof e.nodeId === 'string' && !isStaleSettle(e.nodeId, e.instanceId, e.attemptId)) {
          const safeClass = sanitizeErrorClass(e.errorClass);
          const safeCode = sanitizeErrorCode(e.errorCode);
          endAttempt(e.attemptId, ts, 'blocked', safeCode);
          terminalAt.set(e.nodeId, ts);
          errors.set(e.nodeId, {
            ...(safeClass ? { errorClass: safeClass } : {}),
            ...(safeCode ? { errorCode: safeCode } : {}),
          });
        }
      } else if (e.type === 'nodeCancelled') {
        if (typeof e.nodeId === 'string') {
          cancelledAttempts.set(e.instanceId ?? e.nodeId, e.attemptId);
          if (typeof e.attemptId === 'string') {
            endAttempt(e.attemptId, ts, 'cancelled');
          } else {
            for (const attempt of attemptsByNode.get(e.nodeId) ?? []) {
              if (!e.instanceId || attempt.instanceId === e.instanceId) {
                endAttempt(attempt.attemptId, ts, 'cancelled');
              }
            }
          }
          cancelledAt.set(e.nodeId, ts);
          errors.delete(e.nodeId);
        }
      } else if (e.type === 'nodeRetryRequested') {
        if (typeof e.nodeId === 'string' && typeof e.instanceId === 'string' && regateInstances.has(e.instanceId)) {
          regateInstances.delete(e.instanceId);
          supersedeInstanceInView(e.nodeId, e.instanceId, ts);
        }
      } else if (e.type === 'loopStarted') {
        if (typeof e.loopId === 'string' && !loopStartedAt.has(e.loopId)) {
          loopStartedAt.set(e.loopId, ts);
        }
      } else if (e.type === 'nodeAttemptDrained') {
        endAttempt(e.attemptId, ts, 'interrupted');
      } else if (e.type === 'nodeInstanceSuperseded') {
        if (typeof e.nodeId === 'string' && typeof e.instanceId === 'string') {
          supersedeInstanceInView(e.nodeId, e.instanceId, ts);
        }
      } else if (e.type === 'dagRevised') {
        const effects = e.effects;
        if (effects && typeof effects === 'object') {
          for (const item of Array.isArray(effects.supersede) ? effects.supersede : []) {
            if (!item || typeof item !== 'object') continue;
            if (typeof item.nodeId === 'string' && typeof item.instanceId === 'string') {
              supersedeInstanceInView(
                item.nodeId,
                item.instanceId,
                ts,
                typeof item.waitId === 'string' ? item.waitId : undefined,
              );
            }
          }
          for (const item of Array.isArray(effects.cancel) ? effects.cancel : []) {
            if (!item || typeof item !== 'object') continue;
            if (typeof item.nodeId !== 'string') continue;
            const cancelAttemptId = typeof item.attemptId === 'string' ? item.attemptId : undefined;
            const cancelInstanceId = typeof item.instanceId === 'string' ? item.instanceId : undefined;
            cancelledAttempts.set(cancelInstanceId ?? item.nodeId, cancelAttemptId);
            if (cancelAttemptId) {
              endAttempt(cancelAttemptId, ts, 'cancelled');
            } else {
              for (const attempt of attemptsByNode.get(item.nodeId) ?? []) {
                if (!cancelInstanceId || attempt.instanceId === cancelInstanceId) {
                  endAttempt(attempt.attemptId, ts, 'cancelled');
                }
              }
            }
            cancelledAt.set(item.nodeId, ts);
            errors.delete(item.nodeId);
            pendingGateSince.delete(item.nodeId);
            pendingGateWait.delete(item.nodeId);
          }
          for (const item of Array.isArray(effects.regate) ? effects.regate : []) {
            if (!item || typeof item !== 'object') continue;
            if (typeof item.instanceId === 'string') regateInstances.add(item.instanceId);
          }
        }
      } else if (e.type === 'gateDispatched') {
        if (
          typeof e.nodeId === 'string' &&
          typeof e.waitId === 'string' &&
          !voidedWaitIds.has(e.waitId) &&
          !cancelledCovers(e.instanceId ?? e.nodeId)
        ) {
          pendingGateSince.set(e.nodeId, ts);
          pendingGateWait.set(e.nodeId, e.waitId);
        }
      } else if (e.type === 'gateResolved') {
        if (typeof e.nodeId === 'string' && typeof e.waitId === 'string') {
          voidedWaitIds.add(e.waitId);
          if (pendingGateWait.get(e.nodeId) === e.waitId) {
            pendingGateSince.delete(e.nodeId);
            pendingGateWait.delete(e.nodeId);
          }
        }
      } else if (e.type === 'nodeSkipped') {
        if (typeof e.nodeId === 'string') skippedAt.set(e.nodeId, ts);
      } else if (e.type === 'hostEffectUncertain') {
        // After a cancellation cut this is audit/terminal-warning state only
        // (mirrors state.ts); otherwise close the open host attempt as blocked
        // and stamp the block time.
        if (cancelRequestId === undefined && typeof e.nodeId === 'string') {
          endAttempt(e.attemptId, ts, 'blocked', e.errorCode);
          blockedAt.set(e.nodeId, ts);
        }
      } else if (e.type === 'loopIterationDecision') {
        if (typeof e.loopId === 'string') {
          // enum only — e.detail can quote agent-written strings, never project it.
          (loopDecisions.get(e.loopId) ?? loopDecisions.set(e.loopId, []).get(e.loopId)!)
            .push({ iteration: e.iteration, decision: e.decision });
          // Exhausted blocks the LOOP container with no nodeBlocked event on the
          // loop id, so stamp the block time here for the waiting display.
          if (e.decision === 'exhausted') blockedAt.set(e.loopId, ts);
        }
      }
    } catch {
      /* isolate any malformed event so healthy events still project */
    }
  }

  // Prefer the dag's node order (covers not-yet-dispatched nodes); fall back to
  // whatever the journal has seen if dag.json is missing.  Loop body INSTANCES
  // exist only in the journal (dag.json holds the body template) — append them
  // after the dag order, in first-dispatch order.
  const dagById = new Map(dagNodes.map((n) => [n.id, n]));
  const instanceIds = [...loopRefs.keys()].filter((id) => !dagById.has(id));
  const pendingAdded = (revisions?.pendingNodes ?? []).filter((node) => !dagById.has(node.id));
  for (const node of pendingAdded) dagById.set(node.id, node);
  const ids = dagNodes.length
    ? [...dagNodes.map((n) => n.id), ...pendingAdded.map((n) => n.id), ...instanceIds]
    : [...snap.nodes.keys()];

  // (loopId, iteration, bodyNodeId) → instance id, so an instance's template
  // depends map to its SAME-round sibling instances (structured refs only —
  // never derived by parsing the opaque instance id).
  const instByKey = new Map<string, string>();
  for (const [id, ref] of loopRefs) instByKey.set(`${ref.loopId}\0${ref.iteration}\0${ref.bodyNodeId}`, id);
  const instanceMeta = (id: string): { depends: string[]; goal?: string; bot?: string } | undefined => {
    const ref = loopRefs.get(id);
    if (!ref) return undefined;
    const loopNode = dagById.get(ref.loopId);
    const tpl = loopNode?.body?.get(ref.bodyNodeId);
    if (!tpl) return undefined;
    return {
      depends: tpl.depends
        .map((d) => instByKey.get(`${ref.loopId}\0${ref.iteration}\0${d}`))
        .filter((x): x is string => Boolean(x)),
      goal: tpl.goal,
      // Same inheritance the runtime freezes with (freezeDagBotSnapshots).
      bot: tpl.bot ?? loopNode?.bot,
    };
  };
  // Selector → display-safe bot view. A missing selector is the run's default
  // bot, keyed `''` in bots.snapshot.json exactly like the runtime. Without a
  // snapshot (manual / pre-envelope runs) fall back to the authored selector.
  const botView = (selector: string | undefined): RunNodeBotView | undefined => {
    const snapshot = botSnapshots.get(selector ?? '');
    if (!snapshot && selector === undefined) return undefined;
    const larkAppId = snapshot?.larkAppId;
    const name = larkAppId ? opts.botName?.(larkAppId) : undefined;
    return {
      ...(selector !== undefined ? { selector } : {}),
      ...snapshot,
      ...(name ? { name } : {}),
    };
  };

  const isTerminalRun = TERMINAL_RUN_STATUSES.has(snap.runStatus);

  const nodes: RunNodeView[] = ids.map((id) => {
    const nodeState = snap.nodes.get(id);
    const status = (nodeState?.status ?? 'pending') as V3NodeStatus;
    const sess = sessions.get(id);
    const inst = instanceMeta(id);
    const authored = dagById.get(id);
    const attempts = attemptsByNode.get(id) ?? [];
    const current = attempts[attempts.length - 1];
    const effectiveInstanceId = nodeState?.effectiveInstanceId;
    const resolvedAttemptId =
      (effectiveInstanceId ? snap.attempts.get(effectiveInstanceId) : undefined) ??
      snap.attempts.get(id);
    const view: RunNodeView = {
      id,
      status,
      depends: inst?.depends ?? authored?.depends ?? [],
      goal: inst?.goal ?? authored?.goal,
      attemptId: resolvedAttemptId,
      hasPtyLog: Boolean(sess?.ptyLogPath),
      hasManifest: manifests.has(id),
      attempts,
    };
    if (authored?.executor) {
      view.host = { executor: authored.executor };
    } else if (inst || (authored && !authored.isLoop)) {
      const bot = botView(inst ? inst.bot : authored?.bot);
      if (bot) view.bot = bot;
    }
    const startedAt = current?.startedAt ?? loopStartedAt.get(id);
    if (startedAt !== undefined && (status === 'running' || TERMINAL_NODE_STATUSES.has(status)) && status !== 'skipped') {
      view.startedAt = startedAt;
    }
    if (TERMINAL_NODE_STATUSES.has(status)) {
      // Latest known stamp, not a priority chain: a retry can settle the node
      // WITHOUT opening an attempt row (host input rejected before its intent),
      // so the node-level terminal stamp can be newer than the last attempt's end.
      const endedAt = latestStamp(
        status === 'skipped' ? [skippedAt.get(id)] : status === 'superseded'
          ? [supersededAt.get(id), current?.endedAt]
          : status === 'cancelled'
            ? [cancelledAt.get(id), current?.endedAt]
            : [terminalAt.get(id), current?.endedAt, blockedAt.get(id)],
      );
      if (endedAt !== undefined) view.endedAt = endedAt;
    }
    if (status === 'gateWaiting') {
      const since = pendingGateSince.get(id);
      if (since !== undefined) view.gateSince = since;
    }
    if (sess?.sessionId) {
      view.webTerminal = {
        sessionId: sess.sessionId,
        ...(sess.webPort !== undefined ? { webPort: sess.webPort } : {}),
        status: !isTerminalRun && status === 'running' ? 'live' : 'closed',
      };
    }
    const err = errors.get(id);
    if (err && (status === 'blocked' || status === 'failed')) {
      if (err.errorClass) view.errorClass = err.errorClass;
      if (err.errorCode) view.errorCode = err.errorCode;
    }
    const dagNode = dagById.get(id);
    if (dagNode?.isLoop) view.isLoop = true;
    const ls = snap.loops.get(id);
    if (ls) {
      view.isLoop = true;
      view.loopState = {
        iteration: ls.iteration,
        maxIterations: dagNode?.maxIterations,
        granted: ls.granted,
        lastDecision: ls.lastDecision,
        decisions: loopDecisions.get(id) ?? [],
        bodyTemplate: [...(dagNode?.body ?? new Map())].map(([bid, t]) => ({ id: bid, depends: t.depends })),
      };
    }
    const ref = loopRefs.get(id);
    if (ref) view.loop = ref;
    const mark = revisions?.marks.get(id);
    if (mark) view.revisionMark = mark;
    const pendingChange = revisions?.pendingChanges.get(id);
    if (pendingChange) view.pendingChange = pendingChange;
    const handled = interventions.get(id);
    if (handled?.length) {
      view.interventions = handled.map((item) => ({
        ...item,
        reason: sanitizeProjectedText(item.reason, MAX_PROJECTED_TEXT_LEN),
      }));
    }
    const checkpoint = checkpoints?.states.get(id);
    if (checkpoint) view.checkpoint = checkpoint;
    const waitingOn = checkpoints?.waiting.get(id);
    if (waitingOn?.length && status === 'pending') view.waitingOnCheckpoint = waitingOn;
    if (authored?.placement === 'main' && !inst) view.placement = 'main';
    const handoff = handoffs?.get(id);
    if (handoff) view.handoff = handoff;
    return view;
  });

  return {
    runId,
    runStatus: snap.runStatus,
    failedNodeId: snap.failedNodeId,
    blockedNodeId: snap.blockedNodeId,
    nodes,
    ...(revisions ? { revision: revisions.view } : {}),
    generatedAt: (opts.now ?? Date.now)(),
  };
}

interface ProjectedRevisions {
  view: RunRevisionView;
  effectiveNodes?: DagNodeLite[];
  pendingNodes?: DagNodeLite[];
  marks: Map<string, 'added' | 'changed'>;
  pendingChanges: Map<string, 'add' | 'remove' | 'change'>;
}

/**
 * Whether the run hands its goal nodes to bot sessions. The validated
 * run.json decides (`nodeExecutor: "bot"` is frozen there at approval); the
 * journal's `runStarted` stamp only adds runs without one. Runs started
 * through `workflow start` before the stamp moved into the start intent have
 * an unstamped `runStarted` (the start intent roots the journal before the
 * runtime could stamp it), so the journal alone misses them. Defensive: an
 * unreadable, symlinked, or oversized envelope falls back to the stamp.
 */
function isBotExecutedRunDir(
  runDir: string,
  events: StoredEvent[],
  maxMetaFileBytes: number,
  realRunDir?: string,
): boolean {
  try {
    const bytes = safeReadFileBounded(join(runDir, 'run.json'), maxMetaFileBytes, realRunDir);
    if (bytes) {
      const envelope = validateRunEnvelope(
        JSON.parse(bytes.toString('utf-8')) as unknown,
        basename(runDir),
      );
      if ('nodeExecutor' in envelope && envelope.nodeExecutor === 'bot') return true;
    }
  } catch { /* fall through to the journal stamp */ }
  return events.some((event) => event.type === 'runStarted' && event.nodeExecutor === 'bot');
}

/** The latest handoff of every node of a bot-executed run (§5.5; display
 *  only; degrades to none). Keyed like RunView nodes (dispatch nodeId). */
function projectHandoffs(
  runDir: string,
  events: StoredEvent[],
  maxMetaFileBytes: number,
  realRunDir?: string,
): Map<string, NonNullable<RunNodeView['handoff']>> | undefined {
  let attempts: ReturnType<typeof foldV3ExternalAttempts>;
  try {
    attempts = foldV3ExternalAttempts(events);
  } catch {
    return undefined;
  }
  let runTitle: string | undefined;
  const out = new Map<string, NonNullable<RunNodeView['handoff']>>();
  for (const attempt of attempts.values()) {
    if (attempt.phase === 'dispatched' || !attempt.placement) continue;
    const placement = attempt.placement === 'main' ? 'main' : 'topic';
    let title: string | undefined;
    if (placement === 'main' && attempt.handoffMessageId) {
      runTitle ??= readRunTitle(runDir, maxMetaFileBytes, realRunDir);
      // The handoff card's own title (v3-node-card buildV3HandoffCard).
      title = `【工作流任务】${runTitle} · ${attempt.nodeId}（第 ${attemptNumber(attempt.attemptId) ?? 1} 次）`;
    }
    out.set(attempt.nodeId, {
      placement,
      ...(attempt.sentAt !== undefined ? { at: attempt.sentAt } : {}),
      ...(title ? { title } : {}),
      // Accepted into a busy main-topic session's queue, not started (§5.5).
      ...(attempt.startPending && !attempt.closed ? { queued: true as const } : {}),
    });
  }
  return out;
}

/** spec.json `title`, else the run id (as the handoff cards name the run). */
function readRunTitle(
  runDir: string,
  maxMetaFileBytes: number,
  realRunDir?: string,
): string {
  const bytes = safeReadFileBounded(join(runDir, 'spec.json'), maxMetaFileBytes, realRunDir);
  if (bytes) {
    try {
      const spec = JSON.parse(bytes.toString('utf-8')) as { title?: unknown };
      if (typeof spec.title === 'string' && spec.title.trim()) {
        return sanitizeProjectedText(spec.title.trim(), MAX_PROJECTED_TEXT_LEN);
      }
    } catch { /* fall through */ }
  }
  return sanitizeProjectedText(runDir.split(sep).pop() ?? '', MAX_PROJECTED_TEXT_LEN);
}

/** Checkpoint holds of a bot-executed run (display only; degrades to none). */
function projectCheckpoints(
  runDir: string,
  events: StoredEvent[],
  maxMetaFileBytes: number,
  realRunDir?: string,
): { states: Map<string, 'holding' | 'reviewed' | 'notReviewed'>; waiting: Map<string, string[]> } | undefined {
  try {
    const authorized = readAuthorizedDag(runDir, maxMetaFileBytes, realRunDir);
    if (!authorized) return undefined;
    const readRevisionFile = boundedRevisionReader(runDir, maxMetaFileBytes, realRunDir);
    const effective = tryLoadEffectiveV3Dag(runDir, authorized, events, readRevisionFile)?.dag ?? authorized;
    const successes = v3CheckpointSuccesses({
      events,
      dag: effective,
      markedSince: v3CheckpointMarkedSince(runDir, authorized, events, readRevisionFile),
    });
    if (successes.length === 0) return undefined;
    const states = new Map<string, 'holding' | 'reviewed' | 'notReviewed'>();
    for (const success of successes) {
      states.set(success.nodeId, !success.released ? 'holding'
        : success.released.reason === 'wakeTurnEnded' ? 'reviewed' : 'notReviewed');
    }
    const holding = new Set(successes.filter((success) => !success.released).map((success) => success.nodeId));
    const waiting = new Map<string, string[]>();
    for (const node of effective.nodes) {
      const behind = node.depends.map((dep) => dep.from).filter((from) => holding.has(from));
      if (behind.length > 0) waiting.set(node.id, behind);
    }
    return { states, waiting };
  } catch {
    return undefined;
  }
}

/** Minimal read of run.json for the initiator role (no schema import: this
 *  projection stays defensive and dependency-light). */
function readInitiatorOpenId(
  runDir: string,
  maxMetaFileBytes: number,
  realRunDir?: string,
): string | undefined {
  const bytes = safeReadFileBounded(join(runDir, 'run.json'), maxMetaFileBytes, realRunDir);
  if (!bytes) return undefined;
  try {
    const raw = JSON.parse(bytes.toString('utf-8')) as {
      authorization?: { kind?: unknown; authorizedByOpenId?: unknown };
      chatBinding?: { ownerOpenId?: unknown };
    };
    if (!raw || typeof raw !== 'object') return undefined;
    const gate2 = raw.authorization?.kind === 'gate2' ? raw.authorization.authorizedByOpenId : undefined;
    const owner = raw.chatBinding?.ownerOpenId;
    return typeof gate2 === 'string' ? gate2 : typeof owner === 'string' ? owner : undefined;
  } catch {
    return undefined;
  }
}

/** Effective flow + revision history for the graph. Defensive: a corrupt or
 *  tampered revision degrades to the last verifiable flow with a flag. */
function projectRevisions(
  runDir: string,
  events: StoredEvent[],
  approvedNodes: DagNodeLite[],
  botSnapshots: Map<string, Omit<RunNodeBotView, 'selector' | 'name'>>,
  initiator: string | undefined,
  maxMetaFileBytes: number,
  realRunDir?: string,
): ProjectedRevisions | undefined {
  let history: V3RevisionHistory;
  try {
    history = foldV3Revisions(events);
  } catch {
    return { view: { current: 1, history: [], integrityError: true }, marks: new Map(), pendingChanges: new Map() };
  }
  if (history.records.length === 0) return undefined;
  const role = (record: { by: string }): RunRevisionEntryView['by'] =>
    record.by === 'main_bot' ? 'mainBot' : record.by === initiator ? 'initiator' : 'other';
  let integrityError = false;
  let effectiveNodes: DagNodeLite[] | undefined;
  let verifiedRevision = 1;
  const authorizedDag = readAuthorizedDag(runDir, maxMetaFileBytes, realRunDir);
  for (const record of history.applied) {
    const verified = authorizedDag
      ? readVerifiedRevisionProjection(runDir, record, authorizedDag, maxMetaFileBytes, realRunDir)
      : undefined;
    if (!verified) {
      integrityError = true;
      break;
    }
    effectiveNodes = verified.nodes;
    verifiedRevision = record.revision;
    for (const [selector, snap] of verified.bots) {
      if (botSnapshots.has(selector)) continue;
      botSnapshots.set(selector, {
        ...(typeof snap.larkAppId === 'string' ? { larkAppId: snap.larkAppId } : {}),
        ...(typeof snap.cliId === 'string' ? { cliId: snap.cliId } : {}),
        ...(typeof snap.model === 'string' && snap.model ? { model: snap.model } : {}),
      });
    }
  }
  const current = effectiveNodes ?? approvedNodes;
  const approvedById = new Map(approvedNodes.map((node) => [node.id, node]));
  const marks = new Map<string, 'added' | 'changed'>();
  if (effectiveNodes) {
    for (const node of effectiveNodes) {
      const approved = approvedById.get(node.id);
      if (!approved) marks.set(node.id, 'added');
      else if (approved.signature !== node.signature) marks.set(node.id, 'changed');
    }
  }
  const pendingChanges = new Map<string, 'add' | 'remove' | 'change'>();
  let pendingNodes: DagNodeLite[] | undefined;
  const pending = history.pending;
  if (pending) {
    const verified = authorizedDag
      ? readVerifiedRevisionProjection(runDir, pending, authorizedDag, maxMetaFileBytes, realRunDir)
      : undefined;
    if (verified) {
      const proposed = verified.nodes;
      pendingNodes = proposed;
      const currentById = new Map(current.map((node) => [node.id, node]));
      const proposedIds = new Set(proposed.map((node) => node.id));
      for (const node of proposed) {
        const before = currentById.get(node.id);
        if (!before) pendingChanges.set(node.id, 'add');
        else if (before.signature !== node.signature) pendingChanges.set(node.id, 'change');
      }
      for (const node of current) if (!proposedIds.has(node.id)) pendingChanges.set(node.id, 'remove');
      for (const nodeId of pending.touched ?? []) if (!pendingChanges.has(nodeId)) pendingChanges.set(nodeId, 'change');
    } else {
      integrityError = true;
    }
  }
  return {
    view: {
      current: integrityError ? verifiedRevision : history.current,
      history: history.records.map((record) => ({
        revision: record.revision,
        state: record.state,
        summary: sanitizeProjectedText(record.summary, MAX_PROJECTED_TEXT_LEN),
        by: role(record),
        at: record.appliedAt ?? record.ts,
        confirmed: !!record.approvedBy,
        ...(record.rejected ? { rejectedReason: record.rejected.reason } : {}),
        ...(record.by === 'main_bot' && record.auto?.reason
          ? { reason: sanitizeProjectedText(record.auto.reason, MAX_PROJECTED_TEXT_LEN) }
          : {}),
      })),
      ...(pending
        ? { pending: { revision: pending.revision, summary: sanitizeProjectedText(pending.summary, MAX_PROJECTED_TEXT_LEN) } }
        : {}),
      ...(integrityError ? { integrityError: true } : {}),
    },
    ...(effectiveNodes ? { effectiveNodes } : {}),
    ...(pendingNodes ? { pendingNodes } : {}),
    marks,
    pendingChanges,
  };
}

/**
 * Validate a caller-supplied `runId`, resolve it under `runsDir` (re-checking
 * lexical + non-symlink + realpath containment — defense in depth), and project.
 * Returns `undefined` for an invalid id / traversal / symlink escape / missing run.
 */
export function projectRunById(
  runsDir: string,
  runId: string,
  opts: ProjectRunOptions = {},
): RunView | undefined {
  const resolved = resolveContainedRunDir(runsDir, runId);
  if (!resolved) return undefined;
  return projectRun(runId, resolved.runDir, opts);
}

/**
 * Resolve a live ephemeral v3 worker for the central `/s/<sessionId>` proxy.
 * Journal + materialized state are the authority: only the current running
 * attempt of a non-terminal run with a persisted per-boot read capability can
 * register a port. Scans newest-first with directory/byte caps and raw-buffer
 * pre-filtering to bound latency and isolate corrupt runs.
 */
export function liveV3TerminalPortForSession(
  runsDir: string,
  sessionId: string,
  opts: LiveTerminalLookupOptions = {},
): number | undefined {
  if (
    typeof sessionId !== 'string' ||
    sessionId.length === 0 ||
    sessionId.length > MAX_SESSION_ID_LEN
  ) {
    return undefined;
  }
  const maxScanRuns = normalizePositiveLimit(opts.maxScanRuns, DEFAULT_MAX_SCAN_RUNS);
  const maxJournalBytes = normalizePositiveLimit(opts.maxJournalBytes, DEFAULT_MAX_JOURNAL_BYTES);

  let entries: Dirent[];
  try {
    entries = readdirSync(runsDir, { withFileTypes: true });
  } catch {
    return undefined;
  }

  const candidateNames = entries
    .filter((entry) => !entry.isSymbolicLink() && entry.isDirectory() && isValidRunId(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => b.localeCompare(a))
    .slice(0, maxScanRuns);

  for (const runId of candidateNames) {
    try {
      const resolved = resolveContainedRunDir(runsDir, runId);
      if (!resolved) continue;
      const journalPath = join(resolved.runDir, 'journal.ndjson');
      const raw = safeReadFileBounded(journalPath, maxJournalBytes, resolved.realRunDir);
      if (!raw || !raw.includes(sessionId)) continue;
      const events = parseJournalBuffer(raw);
      if (!events) continue;
      const snapshot = materialize(events);
      if (TERMINAL_RUN_STATUSES.has(snapshot.runStatus)) continue;
      const sessions = foldProjectedSessionReadies(events, snapshot);
      let selected: ProjectedSessionReady | undefined;
      for (const [nodeId, ready] of sessions) {
        if (ready.sessionId !== sessionId || !ready.viewToken || ready.webPort === undefined) continue;
        const nodeState = snapshot.nodes.get(nodeId);
        const effectiveInstanceMatches = ready.instanceId
          ? nodeState?.effectiveInstanceId === ready.instanceId
          : nodeState?.effectiveInstanceId === undefined;
        if (
          nodeState?.status === 'running' &&
          effectiveInstanceMatches &&
          snapshot.attempts.get(ready.instanceId ?? nodeId) === ready.attemptId &&
          (!selected || ready.eventIndex > selected.eventIndex)
        ) selected = ready;
      }
      if (selected?.webPort !== undefined) return selected.webPort;
    } catch {
      continue;
    }
  }
  return undefined;
}

export interface OpenPtyLog {
  /** Display/debug label only; readers must use the pinned fd. */
  path: string;
  fd: number;
  size: number;
}

/**
 * Server-side opener for a node's raw PTY log (for the replay endpoint).
 * The absolute path is NEVER in the public RunView. The returned descriptor is
 * the exact non-symlink regular inode validated to stay inside the canonical
 * run dir, so a later path swap cannot redirect the HTTP stream. The caller
 * owns the fd and must close it (directly or through a stream with autoClose).
 */
export function openPtyLogFor(runsDir: string, runId: string, nodeId: string): OpenPtyLog | undefined {
  if (!isValidRunId(runId) || typeof nodeId !== 'string' || nodeId.length === 0) return undefined;
  const resolved = resolveContainedRunDir(runsDir, runId);
  if (!resolved) return undefined;
  const { runDir, realRunDir } = resolved;
  const journalPath = join(runDir, 'journal.ndjson');

  // Read-only endpoint: a corrupt or oversized journal degrades to
  // "no pty log" (→ 404) rather than a 500 (hardening #11 read-only carve-out).
  const events = readJournalBounded(journalPath, DEFAULT_MAX_JOURNAL_BYTES, realRunDir);
  if (!events) return undefined;
  const snapshot = safeMaterialize(events);
  const recorded = foldProjectedSessionReadies(events, snapshot).get(nodeId)?.ptyLogPath;
  if (!recorded) return undefined;

  // Resolve relative paths against `runDir` (never process.cwd()), and forbid
  // selecting `runDir` itself or anything lexically outside it.
  const abs = resolve(runDir, recorded);
  if (!isStrictlyInsideDir(runDir, abs) && !isStrictlyInsideDir(realRunDir, abs)) {
    return undefined;
  }
  const opened = openRegularFilePinned(abs, undefined, realRunDir);
  if (!opened) return undefined;
  return { path: abs, fd: opened.fd, size: opened.size };
}

export interface RunSummary {
  runId: string;
  runStatus: V3RunStatus;
  nodeCount: number;
}

/** Lightweight summary for `listRuns`: avoids loading bot snapshots,
 *  interventions, checkpoints, and handoffs for every historical run while
 *  preserving exact `runStatus` and `nodeCount` semantics. */
function summarizeRun(
  runId: string,
  runDir: string,
  realRunDir: string,
  maxJournalBytes: number,
  maxMetaFileBytes: number,
): RunSummary {
  const events: StoredEvent[] =
    readJournalBounded(join(runDir, 'journal.ndjson'), maxJournalBytes, realRunDir) ?? [];
  const snap = safeMaterialize(events);
  const approvedNodes = readDagNodes(runDir, maxMetaFileBytes, realRunDir);

  let dagNodes = approvedNodes;
  let pendingNodes: DagNodeLite[] = [];
  if (events.some((e) => e.type === 'dagRevised' || e.type === 'dagRevisionProposed')) {
    try {
      const history = foldV3Revisions(events);
      const authorizedDag = readAuthorizedDag(runDir, maxMetaFileBytes, realRunDir);
      for (const record of history.applied) {
        const verified = authorizedDag
          ? readVerifiedRevisionProjection(runDir, record, authorizedDag, maxMetaFileBytes, realRunDir)
          : undefined;
        if (!verified) break;
        dagNodes = verified.nodes;
      }
      if (history.pending && authorizedDag) {
        const verified = readVerifiedRevisionProjection(
          runDir,
          history.pending,
          authorizedDag,
          maxMetaFileBytes,
          realRunDir,
        );
        if (verified) pendingNodes = verified.nodes;
      }
    } catch { /* degrade to approvedNodes */ }
  }

  let nodeCount: number;
  if (dagNodes.length > 0) {
    const ids = new Set(dagNodes.map((n) => n.id));
    for (const node of pendingNodes) ids.add(node.id);
    for (const e of events) {
      if (e.type === 'nodeDispatched' && e.loop && typeof e.nodeId === 'string') {
        ids.add(e.nodeId);
      }
    }
    nodeCount = ids.size;
  } else {
    nodeCount = snap.nodes.size;
  }

  return {
    runId,
    runStatus: snap.runStatus,
    nodeCount,
  };
}

/** List runs under `runsDir` (dirs that have a regular journal.ndjson),
 *  newest-first by name (runIds carry a `<slug>-<yymmdd-hhmm>` stamp so name
 *  sort ≈ time sort). Bounded by scan cap and isolated per run so one bad
 *  directory never breaks the list. */
export function listRuns(runsDir: string, opts: ListRunsOptions = {}): RunSummary[] {
  const maxScanRuns = normalizePositiveLimit(opts.maxScanRuns, DEFAULT_MAX_SCAN_RUNS);
  const maxJournalBytes = normalizePositiveLimit(opts.maxJournalBytes, DEFAULT_MAX_JOURNAL_BYTES);
  const maxMetaFileBytes = normalizePositiveLimit(opts.maxMetaFileBytes, DEFAULT_MAX_META_FILE_BYTES);

  let entries: Dirent[];
  try {
    entries = readdirSync(runsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const candidateNames = entries
    .filter((entry) => !entry.isSymbolicLink() && entry.isDirectory() && isValidRunId(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => b.localeCompare(a))
    .slice(0, maxScanRuns);

  const out: RunSummary[] = [];
  for (const runId of candidateNames) {
    try {
      const resolved = resolveContainedRunDir(runsDir, runId);
      if (!resolved) continue;
      const journalPath = join(resolved.runDir, 'journal.ndjson');
      // Only require journal.ndjson to exist as a contained regular file
      // (oversize or mid-file corrupt journals still degrade to a sparse entry
      // rather than disappearing or throwing).
      let jst: ReturnType<typeof lstatSync>;
      try {
        jst = lstatSync(journalPath);
      } catch {
        continue;
      }
      if (jst.isSymbolicLink() || !jst.isFile()) continue;
      if (!isStrictlyInsideDir(resolved.realRunDir, realpathSync(journalPath))) continue;
      out.push(summarizeRun(runId, resolved.runDir, resolved.realRunDir, maxJournalBytes, maxMetaFileBytes));
    } catch {
      continue;
    }
  }
  return out;
}
