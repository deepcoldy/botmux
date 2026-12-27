/**
 * Incremental reader for Claude Code transcript JSONL files.
 *
 * Used by the adopt-bridge pipeline (worker.ts) to:
 *   1. baseline the transcript at attach time so historical messages aren't
 *      replayed to Lark.
 *   2. drain newly-appended assistant messages between user turns.
 *   3. tolerate truncation, rotation, half-written JSON lines, and races with
 *      Claude Code's writer.
 *
 * The functions are pure (no fs.watch — that's the worker's wakeup concern)
 * to keep them unit-testable.
 */
import { existsSync, openSync, readSync, closeSync, statSync, readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { compareClaudeTranscriptActivity, type ClaudeTranscriptActivity } from './claude-transcript-activity.js';
import { basename, dirname, join } from 'node:path';
import { baselineJsonlCursor, beginJsonlDrain, scanJsonlBackward, scanJsonlFromOffset } from './jsonl-cursor.js';
import type { ModelFallbackState } from '../types.js';
// cot-subject 只用语言内建、不引任何仓库模块，等价于内联，不违反本文件的
// dependency-free 口径；独立成模块是为了和渲染层共用同一份字段优先级。
import { boundSubjectForTransport, subjectFromInputObject } from './cot-subject.js';
// provider-retry-hint 同样零依赖（只用语言内建）。
import { parseProviderRetryAtMs } from './provider-retry-hint.js';
import { PROMPT_CACHE_KEEPALIVE_TAG } from './prompt-cache-policy.js';
import { unwrapClaudePastedContent } from '../utils/prompt-display-strip.js';

/** Read the session identity published by one live Claude Code process. */
export function readClaudeSessionMeta(
  pid: number,
): { sessionId?: string; cwd?: string; startedAt?: number } | undefined {
  try {
    const raw = readFileSync(join(homedir(), '.claude', 'sessions', `${pid}.json`), 'utf-8');
    const data = JSON.parse(raw) as Record<string, unknown>;
    return {
      sessionId: typeof data.sessionId === 'string' ? data.sessionId : undefined,
      cwd: typeof data.cwd === 'string' ? data.cwd : undefined,
      startedAt: typeof data.startedAt === 'number' ? data.startedAt : undefined,
    };
  } catch {
    return undefined;
  }
}

/** Stable enough to skip rebuilding derived history when none of its inputs changed. */
export function transcriptFilesSignature(paths: readonly string[]): string {
  return paths.map(path => {
    try {
      const stat = statSync(path);
      return `${path}\0${stat.size}\0${stat.mtimeMs}`;
    } catch {
      return `${path}\0missing`;
    }
  }).join('\n');
}

/** Subset of Claude Code's JSONL event shape we care about. */
export interface TranscriptEvent {
  type?: string;
  subtype?: string;
  uuid?: string;
  /** Parent record UUID in Claude Code's conversation tree (`null` on a root record). */
  parentUuid?: string | null;
  /** Request identifier present on `type:"api-request"` records. */
  id?: string;
  /** Present on user interrupt records when Claude Code cancels an active message. */
  interruptedMessageId?: string;
  sessionId?: string;
  timestamp?: string;
  message?: {
    /** Claude Code gives all persisted blocks of one response the same ID. */
    id?: string;
    role?: string;
    content?: unknown;
    /** Claude's API stop reason. `tool_use` is an intra-turn pause; terminal
     * reasons such as `end_turn` / `stop_sequence` close the logical turn. */
    stop_reason?: string | null;
    /** Model that actually served this reply (e.g. `claude-opus-4-8`). Claude
     *  Code writes the placeholder `<synthetic>` on records no model produced:
     *  API-error records (`isApiErrorMessage:true`), local tool calls, and the
     *  bridge-resume placeholder (`isApiErrorMessage:false`, text "No response requested.",
     *  usage all zero, no `requestId`) — see {@link isSyntheticNoModelReplyEvent}. */
    model?: string;
    /** API usage of the request this assistant record answers. */
    usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  };
  /** `type:"api-request"` records (Claude Code ≥2.1.304): which loop sent the
   *  request; the main conversation's are `repl_main_thread`. */
  querySource?: string;
  /** Who put a user record's prompt in (Claude Code ≥2.1.3xx): `human` for one
   *  typed into the CLI, `plugin` for one a plugin injected, … */
  origin?: { kind?: string };
  /** API-error records. When the model call fails, Claude Code writes a
   *  `type:"assistant"` line with `isApiErrorMessage:true` and a machine
   *  `error` code (e.g. "rate_limit", "server_error", "authentication_failed",
   *  "unknown") plus the HTTP `apiErrorStatus`. These carry a human-readable
   *  text block ("You've hit your session limit · resets 10:40pm"), so they
   *  must be excluded from assistant-reply forwarding (they are not a model
   *  answer) and, for rate_limit, routed to usage-limit detection instead. */
  error?: string;
  errorDetails?: unknown;
  isApiErrorMessage?: boolean;
  apiErrorStatus?: number;
  /** Present on `type:"attachment"` lines. The bridge attribution queue
   *  treats `attachment.type === "queued_command"` as a turn-start signal —
   *  Claude writes one of these the moment it dequeues a type-ahead
   *  submission, immediately before the assistant's reply for that turn
   *  starts streaming. `prompt` carries the same content the user typed;
   *  shape is usually `string` but we tolerate the message-style array form
   *  via stringifyUserContent. */
  attachment?: {
    type?: string;
    prompt?: unknown;
    commandMode?: string;
    /** A peer Agent report is internal context, not a newly submitted prompt. */
    origin?: { kind?: string };
    /** Hook event / name for hook_* attachments (e.g. `Stop`, `PostToolUse`). */
    hookEvent?: string;
    hookName?: string;
    /** Content array/text carried by `hook_additional_context` / `hook_error_during_execution`. */
    content?: unknown;
    /** Blocking payload carried by `hook_blocking_error`. */
    blockingError?: unknown;
    /** Stop reason carried by `hook_stopped_continuation`. */
    message?: string;
  };
  /** Present on `type:"system", subtype:"stop_hook_summary"` records. */
  hookErrors?: unknown;
  /** Indices in `hookErrors` produced by non-blocking hook failures (Claude Code ≥2.1.332). */
  failedHookErrorIndexes?: unknown;
  /** Additional contexts returned by Stop hooks (triggers continuation when non-empty). */
  hookAdditionalContext?: unknown;
  /** True when a Stop hook returned `{"continue":false}` and halted continuation. */
  preventedContinuation?: boolean;
  /** Stop reason reported by `stop_hook_summary`. */
  stopReason?: string;
  /** Present on `type:"system"` model-switch records (see
   *  {@link parseClaudeModelFallbackEvent}). `scope:"local"` marks a sub-agent /
   *  side-question fallback that leaves the main session model untouched. */
  scope?: string;
  trigger?: string;
  originalModel?: string;
  fallbackModel?: string;
  apiRefusalCategory?: string;
  /** Claude Code writes `isMeta:true` on internal user records (tool results,
   *  slash-command wrappers, compact summaries). Most are NOT real prompts and
   *  stay filtered by isMeaningfulUserEvent, but the built-in scheduler's fire
   *  record additionally carries `turnOrigin:"scheduled"` and DOES start a
   *  real model turn — see {@link isScheduledTurnStartEvent}. */
  isMeta?: boolean;
  /** Turn-origin discriminator written by Claude Code ≥2.1.281. The built-in
   *  CronCreate scheduler fires turns as user records with
   *  `turnOrigin:"scheduled"` (plus `scheduledTaskId` / `scheduledFireId`).
   *  Older builds (≤2.1.280) omit it; those fires are recognised via
   *  `promptSource === "system"` — see {@link isScheduledTurnStartEvent}. */
  turnOrigin?: string;
  /** Provenance of a user record. Built-in scheduler fire records on older
   *  Claude Code builds (≤2.1.280) carry `promptSource:"system"` but no
   *  turnOrigin. NOTE this field is NOT unique to scheduler fires (cross-
   *  session messages, task_notification on some builds also set it), so it
   *  is only consulted after the isMeta guard AND with scheduledFireId set. */
  promptSource?: string;
  scheduledTaskId?: string;
  scheduledFireId?: string;
  /** Sidechain (sub-agent / Task tool) records and compact-boundary summary
   *  records — both excluded from meaningful turn attribution. */
  isSidechain?: boolean;
  isCompactSummary?: boolean;
  /** Present on `type:"system", subtype:"compact_boundary"` lines (`manual` vs `auto`). */
  compactMetadata?: { trigger?: string };
  /** Claude Code ≥2.1.259 stamps this on a `model_refusal_fallback` copied into
   *  a FORKED session: the record is history the fork inherited, and the switch
   *  it describes does NOT apply to this conversation. Treated as positive
   *  evidence of "no notice here", exactly like a non-Fable switch. */
  neutralizedByFork?: boolean;
  /** Structured result Claude Code stores next to a tool_result (`user` lines).
   *  Background launches are read from here — see {@link backgroundTaskLaunches}. */
  toolUseResult?: unknown;
  /** `type:"queue-operation"` lines: `enqueue` / `dequeue` / `remove` on Claude
   *  Code's input queue, with the queued text in the top-level `content`.
   *  `remove` records additionally carry the queued item's `commandUuid`
   *  (and often its `deliveryId`); `enqueue` / `dequeue` carry neither. */
  operation?: string;
  content?: unknown;
  commandUuid?: string;
  deliveryId?: string;
}

/**
 * True when an event is Claude Code's structured rate-limit record: an
 * `isApiErrorMessage` line whose machine `error` code is "rate_limit" (429).
 * This is the authoritative "we are rate limited" signal — far more reliable
 * than scraping the TUI, and it lands exactly at the turn's terminal boundary.
 * The caller turns this into a `limited` session state via
 * structuredRateLimitState(); it must NOT be forwarded as an assistant reply.
 */
export function isTranscriptRateLimitEvent(ev: TranscriptEvent): boolean {
  if (!ev || typeof ev !== 'object') return false;
  return ev.error === 'rate_limit' || ev.apiErrorStatus === 429;
}

/** Concatenated text blocks of an API-error record, used to recover a human
 *  retry clock ("... resets 10:40pm") when present. Returns '' if none. */
export function apiErrorMessageText(ev: TranscriptEvent): string {
  const content = ev.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b: any) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b: any) => b.text)
      .join(' ');
  }
  return '';
}

/** Claude Code's `/goal` clears itself after an API failure it will not retry
 *  (its own backoff for transient errors runs before this) and records it as
 *  `{type:"system", subtype:"informational", content:"Goal cleared after an
 *  unrecoverable error (<label>): …"}`. Returns that notice, else undefined. */
export function claudeGoalAbortNotice(ev: TranscriptEvent | null | undefined): string | undefined {
  if (!ev || typeof ev !== 'object' || ev.type !== 'system' || ev.subtype !== 'informational' || ev.isSidechain === true) return undefined;
  const content = (ev as { content?: unknown }).content;
  if (typeof content !== 'string') return undefined;
  return /^Goal cleared after an unrecoverable error\b/.test(content) ? content : undefined;
}

/** Follows one main transcript for a goal abort. Remembers the latest API-error
 *  text (the record Claude writes right before clearing the goal, e.g.
 *  "Please run /login · API Error: 403") and yields a single failure message
 *  naming both once the goal is cleared; nothing after that. */
export class ClaudeGoalAbortWatch {
  private lastApiError: string | undefined;
  private reported = false;

  observe(events: readonly TranscriptEvent[]): string | undefined {
    if (this.reported) return undefined;
    for (const ev of events) {
      if (!ev || typeof ev !== 'object' || ev.isSidechain === true) continue;
      if (ev.type === 'assistant') {
        // A real reply after an error means that error was recovered from.
        this.lastApiError = ev.isApiErrorMessage === true ? apiErrorMessageText(ev).trim() : undefined;
        continue;
      }
      const notice = claudeGoalAbortNotice(ev);
      if (!notice) continue;
      this.reported = true;
      return this.lastApiError ? `${notice} Cause: ${this.lastApiError}` : notice;
    }
    return undefined;
  }
}

/** Kind of automatic model switch Claude Code recorded, mapped from the raw
 *  `type:"system"` subtype so the card copy can branch on one stable value. */
export type ClaudeModelFallbackKind = 'refusal' | 'unavailable' | 'consent';

const MODEL_FALLBACK_KIND_BY_SUBTYPE: Record<string, ClaudeModelFallbackKind> = {
  model_refusal_fallback: 'refusal',
  model_fallback: 'unavailable',
  model_consent_fallback: 'consent',
};

/** One parsed model-switch record. `scope: 'local'` is a sub-agent /
 *  side-question fallback: the main session model did NOT change, so surfacing
 *  it would mislead. Builds that predate the field omit it and read as
 *  'session'.
 *
 *  EVERY session-scoped switch parses, including the ones that must NOT raise a
 *  notice — `fable: false` (a routine Opus 5 → Opus 4.8 downgrade) and
 *  `neutralizedByFork` (a record a fork inherited). Dropping those at parse time
 *  was a bug: the backward tail scan would step straight over the newest record
 *  and resurrect an OLDER Fable one, so a notice the user had already left
 *  behind came back. They are positive evidence of "no notice", which only the
 *  newest record can express — see {@link noticeFromSessionRecord}. */
export interface ClaudeModelFallbackRecord extends ModelFallbackState {
  scope: 'session' | 'local';
  /** The configured model this switch fell OFF was a Fable one. Only a fall off
   *  Fable is a product-visible notice. */
  fable: boolean;
  /** The record was copied into a fork and does not apply here. */
  neutralizedByFork: boolean;
}

/** Product state the NEWEST session-scoped record implies: the record itself
 *  when it is a live Fable fallback, or `null` when it says positively that no
 *  notice applies here (fell off a non-Fable model, or a fork neutralised it).
 *  `null` is evidence, not absence — the daemon clears on it. */
function noticeFromSessionRecord(
  rec: ClaudeModelFallbackRecord,
): ClaudeModelFallbackRecord | null {
  return rec.fable && !rec.neutralizedByFork ? rec : null;
}

/** Normalise a model id for comparison: drop a trailing context-window suffix
 *  and lower-case. `originalModel` is written as `claude-fable-5-1[1m]` while an
 *  assistant record's `message.model` is the bare `claude-fable-5-1`; without
 *  this the "user switched back" check can never fire. */
export function normalizeClaudeModelId(value: string | undefined): string | undefined {
  const normalized = value?.trim().replace(/\[[^\]]*\]$/, '').trim().toLowerCase();
  return normalized || undefined;
}

/** True when a model id names a Fable model, whatever its case or context
 *  suffix (`claude-fable-5-1[1m]`, `Claude-Fable-5[1M]`, …). The single
 *  PREDICATE behind the product's "Fable only" scope: the parse records its
 *  verdict on each switch as `fable`, and noticeFromSessionRecord is the only
 *  place that turns it into "show / do not show". */
export function isFableModelId(value: string | undefined): boolean {
  return normalizeClaudeModelId(value)?.startsWith('claude-fable') === true;
}

/** Parse a `type:"system"` model-switch record. Returns undefined for anything
 *  else, and fail-closed for a record missing the uuid or either model id —
 *  a half-written switch must not produce a notice we can never clear. */
export function parseClaudeModelFallbackEvent(
  ev: TranscriptEvent,
): ClaudeModelFallbackRecord | undefined {
  if (!ev || typeof ev !== 'object' || ev.type !== 'system') return undefined;
  const kind = typeof ev.subtype === 'string'
    ? MODEL_FALLBACK_KIND_BY_SUBTYPE[ev.subtype]
    : undefined;
  if (!kind) return undefined;
  const uuid = typeof ev.uuid === 'string' ? ev.uuid.trim() : '';
  const originalModel = typeof ev.originalModel === 'string' ? ev.originalModel.trim() : '';
  const fallbackModel = typeof ev.fallbackModel === 'string' ? ev.fallbackModel.trim() : '';
  if (!uuid || !originalModel || !fallbackModel) return undefined;
  const trigger = typeof ev.trigger === 'string' ? ev.trigger.trim() : '';
  const apiRefusalCategory = typeof ev.apiRefusalCategory === 'string'
    ? ev.apiRefusalCategory.trim()
    : '';
  const observedAt = typeof ev.timestamp === 'string' ? ev.timestamp.trim() : '';
  return {
    uuid,
    kind,
    originalModel,
    fallbackModel,
    scope: ev.scope === 'local' ? 'local' : 'session',
    // PRODUCT DECISION: only a fall *off Fable* is surfaced. Claude Code also
    // records ordinary safety downgrades between non-Fable models (Opus 5 →
    // Opus 4.8), which are routine and must stay invisible. Recorded as a flag
    // rather than a parse rejection so the newest record still terminates the
    // tail scan — see {@link ClaudeModelFallbackRecord}.
    fable: isFableModelId(originalModel),
    neutralizedByFork: ev.neutralizedByFork === true,
    ...(trigger ? { trigger } : {}),
    ...(apiRefusalCategory ? { apiRefusalCategory } : {}),
    ...(observedAt ? { observedAt } : {}),
  };
}

/** True when `ev` is an actual conversation record of the given role (`user` or
 *  `assistant`). Rejects non-conversation records that embed a nested
 *  `message.role` (e.g. Claude Code 2.1.330 `type: "api-request-blob"` carrying
 *  `message.role: "user"` or `"assistant"`), while still accepting synthetic
 *  records that omit `ev.type`. */
export function hasTranscriptRole(
  ev: TranscriptEvent | null | undefined,
  role: 'user' | 'assistant',
): boolean {
  if (!ev || typeof ev !== 'object') return false;
  if (ev.type !== undefined && ev.type !== role) return false;
  return (ev.message?.role ?? ev.type) === role;
}

/** Model that actually served an assistant record. Sub-agent output, API-error
 *  placeholders and Claude's `<synthetic>` sentinel are not the main session's
 *  model, so they yield undefined rather than a false "model changed". */
export function servingModelFromAssistantEvent(ev: TranscriptEvent): string | undefined {
  if (!ev || typeof ev !== 'object' || isClaudeApiRequestBlob(ev)) return undefined;
  if ((ev as any).isSidechain === true) return undefined;
  if (ev.isApiErrorMessage === true || isTranscriptRateLimitEvent(ev)) return undefined;
  if (!hasTranscriptRole(ev, 'assistant')) return undefined;
  const model = ev.message?.model?.trim();
  if (!model || model === '<synthetic>') return undefined;
  return model;
}

/** Drop the transcript-only parse bookkeeping (`scope`, `fable`,
 *  `neutralizedByFork`): what ships to the daemon and gets persisted is the
 *  product state. */
export function modelFallbackStateOf(rec: ClaudeModelFallbackRecord): ModelFallbackState {
  const { scope: _scope, fable: _fable, neutralizedByFork: _neutralized, ...state } = rec;
  return state;
}

/** Upper bound on the backward scan below. Same guard rationale as
 *  TRAEX_RUNTIME_SCAN_MAX_BYTES: the fallback notice is advisory and must never
 *  synchronously parse a multi-GB transcript at bridge start. */
const CLAUDE_MODEL_FALLBACK_SCAN_MAX_BYTES = 4 * 1024 * 1024;

/** Recover the current model-fallback state from a transcript's tail, for the
 *  worker's cold start: baseline cursors straight to EOF, so a switch recorded
 *  before `--resume` / a daemon restart is never drained again.
 *
 *  Scans BACKWARD and stops at the newest session-scoped switch record — the
 *  newest one DECIDES, whatever it says. When it is a live Fable fallback it is
 *  returned; when it fell off a non-Fable model or a fork neutralised it, the
 *  scan returns `fallback: null`, which is positive evidence that no notice
 *  applies. Stepping over such a record to keep hunting for an older Fable one
 *  (the previous behaviour) resurrects a notice the session already left
 *  behind. `fallback` absent means the window simply held no session-scoped
 *  record — no evidence either way.
 *
 *  The serving model is only collected from records NEWER than that stop point
 *  (an assistant reply written before the switch says nothing about what serves
 *  now). With no switch record in the window the serving model is simply the
 *  window's newest one — still useful, because the daemon compares it against
 *  the fallback IT persisted. A non-newline-terminated tail is excluded via
 *  baselineJsonlCursor. */
export function readLatestClaudeModelFallback(path: string): {
  fallback?: ClaudeModelFallbackRecord | null;
  servingModel?: string;
} {
  if (!path || !existsSync(path)) return {};
  let completeEnd: number;
  try { completeEnd = baselineJsonlCursor(path).newOffset; } catch { return {}; }
  if (completeEnd <= 0) return {};

  let fallback: ClaudeModelFallbackRecord | null | undefined;
  let servingModel: string | undefined;
  const emit = () => ({
    ...(fallback !== undefined ? { fallback } : {}),
    ...(servingModel ? { servingModel } : {}),
  });
  const consider = (line: string): boolean => {
    if (!line.trim()) return false;
    let ev: TranscriptEvent;
    try { ev = JSON.parse(line) as TranscriptEvent; } catch { return false; }
    if (!ev || typeof ev !== 'object') return false;
    const rec = parseClaudeModelFallbackEvent(ev);
    if (rec) {
      if (rec.scope === 'local') return false;
      fallback = noticeFromSessionRecord(rec);
      return true;
    }
    if (!servingModel) servingModel = servingModelFromAssistantEvent(ev);
    return false;
  };

  try {
    // The leading fragment at the byte-cap floor is a truncated historical
    // partial and is dropped; at true file start it is a complete record.
    scanJsonlBackward(path, {
      endOffset: completeEnd,
      floor: Math.max(0, completeEnd - CLAUDE_MODEL_FALLBACK_SCAN_MAX_BYTES),
      dropPartialAtFloor: true,
      onLine: (line) => consider(line.toString('utf8')),
    });
  } catch {
    return emit();
  }
  return emit();
}

/** Bound on the tracker's dedupe set. A long session can switch models many
 *  times, so an unbounded set would leak slowly. */
const MODEL_FALLBACK_SEEN_UUIDS_MAX = 256;

/** One report from the worker to the daemon: OBSERVED FACTS ONLY, never a
 *  decision. The worker cannot decide whether the notice should still show —
 *  its transcript window is bounded and it is younger than the session — so it
 *  says what it saw and the daemon, which holds the persisted state, merges:
 *
 *   - `claudeSessionId` — WHICH Claude conversation these facts are about. The
 *     state is per Claude session: `/repo`, `/adopt` and a resume onto another
 *     native session all replace it, and state carried over from the previous
 *     one is either a notice for a conversation this session is no longer
 *     having or (worse) one that can never be cleared. Always present.
 *   - `fallback` — a switch record it had not reported before, or `null` when
 *     the newest session-scoped record is positive evidence that NO notice
 *     applies (fell off a non-Fable model, or neutralised by a fork).
 *   - `servingModel` — the model serving the MAIN thread, whenever that value
 *     changed since its last report. Not gated on Fable: it also drives the
 *     card's usage line, since Claude never emits `active_runtime`.
 *
 *  An ABSENT `fallback` / `servingModel` means "nothing new observed", never
 *  "cleared" — only `fallback: null`, or a `claudeSessionId` that disagrees
 *  with the held state, clears. */
export interface ModelFallbackObservation {
  claudeSessionId: string;
  fallback?: ModelFallbackState | null;
  servingModel?: string;
}

/** Running model-fallback observer for ONE Claude session. Owns the record-uuid
 *  dedupe (the same record is re-drained after a truncation or a jsonl switch),
 *  the "only report the serving model when it changed" rule, and the binding to
 *  the Claude session id all of that describes — so the worker is left with
 *  nothing but "did I see anything worth sending". */
export class ClaudeModelFallbackTracker {
  /** Claude session (jsonl basename) every remembered fact belongs to. Empty
   *  until the first {@link bind}. */
  private claudeSessionId = '';
  private readonly seenUuids = new Set<string>();
  /** Last serving model reported to the daemon, normalised. `undefined` = none
   *  reported yet for the bound session, so the first one always ships. */
  private reportedServingModel: string | undefined;
  /** True while `reportedServingModel` was only populated from a historical
   *  `seed()` scan and has not yet been confirmed by a live `observe()` turn.
   *  The daemon keeps `statuslineActiveModelStale` raised on `seeded: true`
   *  observations after a restart/resume, so the FIRST live assistant turn on
   *  the same model must still ship once (non-seeded) to clear the stale fence,
   *  while subsequent live turns and repeated seeds remain deduplicated. */
  private reportedServingModelFromSeed = false;
  /** Earliest event timestamp (ms) that may count as a genuine LIVE model
   *  proof for the current bridge generation. Set at watcher start / jsonl
   *  switches from the stronger of the mark cutoff and the current CLI process
   *  start. Persisted across drains so a truncation-triggered offset-0 re-read
   *  cannot feed pre-floor history back as a non-seeded proof. `undefined` = no
   *  floor (fresh tracker / adopt), in which case every observed event is live. */
  private liveProofFloorMs: number | undefined;

  get boundClaudeSessionId(): string {
    return this.claudeSessionId;
  }

  /** Raise the live-proof floor to at least `floorMs` (monotonic within a
   *  generation). A lower/undefined value is ignored. */
  advanceLiveProofFloor(floorMs: number | undefined): void {
    if (typeof floorMs !== 'number' || !Number.isFinite(floorMs)) return;
    this.liveProofFloorMs = Math.max(this.liveProofFloorMs ?? -Infinity, floorMs);
  }

  /** Bind to `claudeSessionId`, returning true when that was a SWITCH. A
   *  different id means the bridge moved to another Claude conversation
   *  (`/repo`, `/adopt`, a resume onto another native session, an in-pane
   *  `/clear`): every uuid we deduped and every serving model we reported
   *  describes the old one, so all of it is dropped. Without this the new
   *  session inherits the old one's notice, and — when its real model happens
   *  to equal the old fallback — the serving-model dedupe swallows the very
   *  observation that would have cleared it, leaving a false notice that
   *  survives restarts. */
  bind(claudeSessionId: string): boolean {
    if (claudeSessionId === this.claudeSessionId) return false;
    this.claudeSessionId = claudeSessionId;
    // A native-session switch resets dedupe/model state but NOT the live-proof
    // floor: the floor bounds the current CLI PROCESS generation, which is
    // unchanged by /clear or a pid/fd SID correction. Dropping it here would
    // let a weaker switch cutoff admit history older than the watcher/process
    // boundary. A new process generation clears the floor via {@link reset}.
    this.resetSessionState();
    return true;
  }

  /** Forget everything about the bound session while keeping the
   *  process-generation live-proof floor. */
  private resetSessionState(): void {
    this.seenUuids.clear();
    this.reportedServingModel = undefined;
    this.reportedServingModelFromSeed = false;
  }

  /** Forget everything remembered, including the live-proof floor. Used on
   *  CLI generation teardown / a fresh spawn. */
  reset(): void {
    this.resetSessionState();
    this.liveProofFloorMs = undefined;
  }

  /** Fold newly-drained events in, newest last, and return what the daemon has
   *  not been told yet (or null when there is nothing new). `scope:"local"`
   *  records are skipped outright: a sub-agent fell back on its own and the
   *  main session model is untouched. A session-scoped record that is NOT a
   *  live Fable fallback still counts — it reports `fallback: null`, the
   *  positive "no notice here" the daemon clears on.
   *
   *  Whatever the batch holds, the NEWEST session-scoped record in it decides:
   *  an older one is only reported when no newer record follows it here.
   *
   *  `liveProofFloorMs` (see {@link advanceLiveProofFloor}) is used at a jsonl
   *  switch / restart: the whole drained file is folded (so switch records
   *  beyond the bounded seed tail are still recovered and the newest-record
   *  decision stays correct), but assistant models at or before the floor are
   *  HISTORY and must not act as the non-seeded live confirmation that clears
   *  the restart stale fence. Under a floor, events without a usable timestamp
   *  also cannot prove liveness (fail closed); without a floor every event is
   *  live, matching the default tail-drain path. */
  observe(events: readonly TranscriptEvent[]): ModelFallbackObservation | null {
    let fallback: ClaudeModelFallbackRecord | null | undefined;
    let servingModel: string | undefined;
    for (const ev of events) {
      const rec = parseClaudeModelFallbackEvent(ev);
      if (rec) {
        if (rec.scope === 'local') continue;
        // Replies written BEFORE the switch say nothing about what serves now;
        // shipping one alongside the switch would make the daemon clear the
        // notice the instant it appeared. That holds whether or not the record
        // is new to us, so the reset comes BEFORE the uuid dedupe: a re-drain
        // from offset 0 (a jsonl switch, a baseline self-heal) replays the
        // switch together with every reply that preceded it, and skipping the
        // reset would let one of those older replies reach the daemon as
        // "Claude answered on a different model".
        servingModel = undefined;
        if (this.seenUuids.has(rec.uuid)) {
          // Already reported — but it is still the record that DECIDES, so an
          // OLDER one earlier in the same batch must not outlive it. A drain
          // from offset 0 (a jsonl switch, a truncation re-read) replays the
          // whole file, and the older record is unseen whenever it predates
          // this worker's baseline: without this reset the batch would report
          // it and resurrect a notice the newest record already retired.
          fallback = undefined;
          continue;
        }
        this.acceptSwitch(rec.uuid);
        fallback = noticeFromSessionRecord(rec);
        continue;
      }
      const serving = servingModelFromAssistantEvent(ev);
      // Under a live-proof floor (restart/switch generation), pre-floor assistant
      // replies are history and must not be folded as a live (non-seeded)
      // confirmation of the stale fence. Switch records above are still processed
      // regardless of the floor.
      if (serving && this.isLiveServingEvent(ev)) servingModel = serving;
    }
    return this.report(fallback, servingModel, false);
  }

  /** Whether an assistant event is post-floor LIVE evidence. With no floor set
   *  every event is live (the default tail-drain / adopt path). With a floor,
   *  the event must carry a finite timestamp strictly after it; a missing or
   *  unparseable timestamp fails closed because it cannot prove the current
   *  process answered. */
  private isLiveServingEvent(ev: TranscriptEvent): boolean {
    const floorMs = this.liveProofFloorMs;
    if (floorMs === undefined) return true;
    if (typeof ev.timestamp !== 'string') return false;
    const ms = Date.parse(ev.timestamp);
    return Number.isFinite(ms) && ms > floorMs;
  }

  /** Bind to `claudeSessionId` and report what the transcript tail can show
   *  (see {@link readLatestClaudeModelFallback}).
   *
   *  ALWAYS returns an observation, even when the scan found nothing at all.
   *  The empty one is not a claim that the daemon's notice is stale — it is the
   *  worker declaring WHICH Claude session it is now bridging, which is the
   *  only way state left over from a different one can be dropped. The daemon
   *  ignores an empty message whose `claudeSessionId` matches what it holds, so
   *  a plain worker restart still costs nothing. */
  seed(path: string, claudeSessionId: string): ModelFallbackObservation {
    this.bind(claudeSessionId);
    const seeded = readLatestClaudeModelFallback(path);
    let fallback: ClaudeModelFallbackRecord | null | undefined;
    if (seeded.fallback === null) {
      // No uuid to dedupe on, and none needed: re-sending the same "no notice"
      // is a no-op at the daemon (it lands on the state it already holds).
      fallback = null;
    } else if (seeded.fallback && !this.seenUuids.has(seeded.fallback.uuid)) {
      this.acceptSwitch(seeded.fallback.uuid);
      fallback = seeded.fallback;
    }
    return this.report(fallback, seeded.servingModel, true)
      ?? { claudeSessionId: this.claudeSessionId };
  }

  /** Take a session-scoped switch record we had not seen before.
   *
   *  Resetting `reportedServingModel` here is what keeps a switch BACK visible:
   *  one drain can carry the whole story (fall off Fable → an Opus reply → the
   *  user switches back → a Fable reply). Without the reset the batch's closing
   *  Fable equals the model reported before the fall, gets deduped as
   *  "unchanged", and the daemon receives the fallback with no clearing
   *  evidence — a notice that hangs forever. The first serving model observed
   *  after a switch must always ship, even when its value is old news. */
  private acceptSwitch(uuid: string): void {
    this.rememberUuid(uuid);
    this.reportedServingModel = undefined;
    this.reportedServingModelFromSeed = false;
  }

  private report(
    fallback: ClaudeModelFallbackRecord | null | undefined,
    servingModel: string | undefined,
    seeded = false,
  ): ModelFallbackObservation | null {
    const normalized = normalizeClaudeModelId(servingModel);
    const servingChanged = normalized !== undefined && (
      normalized !== this.reportedServingModel
      || (!seeded && this.reportedServingModelFromSeed)
    );
    if (servingChanged) {
      this.reportedServingModel = normalized;
      this.reportedServingModelFromSeed = seeded;
    }
    if (fallback === undefined && !servingChanged) return null;
    return {
      claudeSessionId: this.claudeSessionId,
      ...(fallback !== undefined
        ? { fallback: fallback === null ? null : modelFallbackStateOf(fallback) }
        : {}),
      ...(servingChanged && servingModel ? { servingModel } : {}),
    };
  }

  private rememberUuid(uuid: string): void {
    this.seenUuids.add(uuid);
    if (this.seenUuids.size > MODEL_FALLBACK_SEEN_UUIDS_MAX) {
      const oldest = this.seenUuids.values().next().value;
      if (oldest !== undefined) this.seenUuids.delete(oldest);
    }
  }
}

/** Provider-neutral terminal semantics derived from one Claude transcript
 * event. The classifier is deliberately fail-closed: an `unknown` API error is
 * retryable only when its bounded text matches a verified transient signature. */
export type ClaudeTerminalOutcome =
  | { status: 'completed' }
  | {
    status: 'failed';
    errorCode: string;
    retryable: boolean;
    /** Retryable failures only: when the provider's own error text says the
     *  request may be retried (gateway "available at", Retry-After, "try
     *  again in 30s"). Absent when it names no usable time. */
    retryAtMs?: number;
    /** The failure is Claude Code's API safety-refusal frame
     *  ({@link isClaudeRefusalErrorEvent}). The error code stays the generic
     *  one; only an opt-in quota fallback chain reads this. */
    safetyRefusal?: true;
  }
  | { status: 'ambiguous'; errorCode: string; retryable: false }
  | { status: 'cancelled'; errorCode: 'user_interrupted'; retryable: false }
  | { status: 'rate_limited'; errorCode: 'provider_rate_limited'; retryable: false };

/**
 * Claude Code's own structured record of a turn ending on an API safety
 * refusal: the assistant error frame it writes when the stream stops with
 * `stop_reason: "refusal"` and no fallback retry runs, either because none is
 * configured or because its own fallback model refused too. Same predicate
 * Claude Code applies to its turn result:
 *
 *     {"type":"assistant","isApiErrorMessage":true,"error":"invalid_request",
 *      "message":{"stop_reason":"refusal","stop_details":{"category":"cyber",…},…}}
 *
 * A refusal its fallback retried leaves a `system/model_refusal_fallback`
 * record instead, and a model answering "I can't help with that" in text is an
 * ordinary reply; neither matches. A gateway that rewrites the refusal into a
 * plain API error drops `stop_reason` and does not match either.
 */
export function isClaudeRefusalErrorEvent(ev: TranscriptEvent | null | undefined): boolean {
  if (!ev || typeof ev !== 'object' || isClaudeApiRequestBlob(ev) || ev.isSidechain === true) return false;
  return ev.isApiErrorMessage === true && hasTranscriptRole(ev, 'assistant')
    && ev.message?.stop_reason === 'refusal';
}

function normalizedApiErrorCode(ev: TranscriptEvent): string {
  return String(ev.error ?? '').trim().toLowerCase();
}

function hasApiErrorSignature(ev: TranscriptEvent, pattern: RegExp): boolean {
  return pattern.test(apiErrorMessageText(ev));
}

/** Attach the provider's own "retry at" to a retryable failure. Relative hints
 *  are anchored at the record's timestamp, not at whenever it is read. */
function withProviderRetryHint(
  ev: TranscriptEvent,
  outcome: { status: 'failed'; errorCode: string; retryable: true },
): Extract<ClaudeTerminalOutcome, { status: 'failed' }> {
  const retryAtMs = parseProviderRetryAtMs(apiErrorMessageText(ev), eventTimeMs(ev) ?? Date.now());
  return retryAtMs === undefined ? outcome : { ...outcome, retryAtMs };
}

/** Model placeholder Claude Code writes on assistant records no model produced. */
export const SYNTHETIC_MODEL_PLACEHOLDER = '<synthetic>';

/** Any non-API-error assistant record Claude Code wrote locally, regardless of
 *  its content shape. Provider-success accounting must exclude all of these;
 *  turn-terminal classification narrows this further for local tool calls. */
export function isSyntheticAssistantRecord(ev: TranscriptEvent | null | undefined): boolean {
  if (!ev || typeof ev !== 'object' || isClaudeApiRequestBlob(ev) || ev.isApiErrorMessage === true) return false;
  return hasTranscriptRole(ev, 'assistant') && ev.message?.model === SYNTHETIC_MODEL_PLACEHOLDER;
}

/**
 * A `type:"assistant"` record that Claude Code wrote WITHOUT calling the model
 * and WITHOUT flagging it as an API error. Observed shape (Claude Code 2.1.263,
 * bridge resume of a turn that was cut mid-flight):
 *
 *     {"type":"assistant","isApiErrorMessage":false,
 *      "message":{"model":"<synthetic>","stop_reason":"stop_sequence",
 *                 "content":[{"type":"text","text":"No response requested."}],
 *                 "usage":{"input_tokens":0,"output_tokens":0,...}}}
 *
 * It is always preceded (same timestamp) by an `isMeta` user record
 * "Continue from where you left off.", and it carries no `requestId`.
 *
 * Such a record has every attribute the queue reads as "the model's final
 * answer" — visible text block, terminal `stop_reason`, not an API error — but
 * the user's message was never answered. Treating it as `completed` closes the
 * Lark turn silently (measured: 53 such records across 26 local sessions, 39 of
 * them directly after a Lark-delivered user message, none surfaced anywhere).
 * Claude also uses `<synthetic>` for local tool calls. Their `tool_use` blocks
 * keep the logical turn open even when stamped with `stop_sequence`.
 */
export function isSyntheticNoModelReplyEvent(ev: TranscriptEvent | null | undefined): boolean {
  if (!ev || !isSyntheticAssistantRecord(ev)) return false;
  return !hasToolUseBlock(ev);
}

export function classifyClaudeTerminalEvent(
  ev: TranscriptEvent,
): ClaudeTerminalOutcome | undefined {
  if (!ev || typeof ev !== 'object' || isClaudeApiRequestBlob(ev) || (ev as any).isSidechain === true) return undefined;
  if (isTranscriptRateLimitEvent(ev)) {
    return {
      status: 'rate_limited',
      errorCode: 'provider_rate_limited',
      retryable: false,
    };
  }
  if (ev.isApiErrorMessage === true) {
    // Before the generic 4xx branch, with the code that branch gives the
    // frame's `invalid_request`: callers that predate the flag see no change.
    if (isClaudeRefusalErrorEvent(ev)) {
      return { status: 'failed', errorCode: 'provider_invalid_request', retryable: false, safetyRefusal: true };
    }
    const code = normalizedApiErrorCode(ev);
    const status = ev.apiErrorStatus;
    if (code.includes('auth') || status === 401 || status === 407) {
      return { status: 'failed', errorCode: 'provider_authentication_failed', retryable: false };
    }
    if (code.includes('permission') || code.includes('authorization') || status === 403) {
      return { status: 'failed', errorCode: 'provider_permission_denied', retryable: false };
    }
    if (code.includes('invalid') || code.includes('terms')
      || (typeof status === 'number' && status >= 400 && status <= 499)) {
      // A 400 caused by an under-sized image is not an ordinary bad request:
      // Claude Code's Read tool returned the image bytes into the turn, and
      // the image block now lives in the session transcript. EVERY later
      // request replays it, so the session stays 400 until the history is
      // cleared (/clear) — re-sending the prompt or continuing cannot work.
      // Give it its own code so the failure card can say that instead of the
      // generic "invalid request, don't retry" line.
      if (hasApiErrorSignature(ev, /image data \d+ failed: Image dimensions are too small/i)) {
        return { status: 'failed', errorCode: 'provider_image_too_small', retryable: false };
      }
      return { status: 'failed', errorCode: 'provider_invalid_request', retryable: false };
    }
    if (code.includes('cancel')) {
      return { status: 'failed', errorCode: 'provider_cancelled', retryable: false };
    }
    if (code === 'unknown' && hasApiErrorSignature(ev, /unexpected\s+eof/i)) {
      return withProviderRetryHint(ev, { status: 'failed', errorCode: 'provider_unexpected_eof', retryable: true });
    }
    if (code === 'server_error'
      || (typeof status === 'number' && status >= 500 && status <= 599)
      || hasApiErrorSignature(ev, /(?:connection\s+(?:reset|lost|closed)|econnreset|http2:\s*client\s+connection\s+lost|closed\s+mid-response|internalserverexception|server\s+unavailable|temporarily\s+unavailable|overload(?:ed)?)/i)) {
      return withProviderRetryHint(ev, { status: 'failed', errorCode: 'provider_server_error', retryable: true });
    }
    return { status: 'ambiguous', errorCode: 'provider_unknown_error', retryable: false };
  }
  if (ev.type === 'system' && ev.subtype === 'turn_duration') return undefined;
  // No model call happened, so nothing was answered; the input is still intact
  // in the transcript, so a continuation can pick it up. `provider_` prefix on
  // purpose: the daemon routes Claude execution failures (Wait-Mode settle,
  // async sink, failure card) on that prefix, and the retry offer stays
  // `caveated` — the cut turn may have run tools before it was resumed.
  if (isSyntheticNoModelReplyEvent(ev)) {
    return { status: 'failed', errorCode: 'provider_no_model_reply', retryable: true };
  }
  return isClaudeTurnTerminalEvent(ev) ? { status: 'completed' } : undefined;
}

/**
 * Authoritative Claude Code end-of-turn markers observed in its JSONL:
 *
 * - the final non-sidechain assistant message carries a non-tool stop reason;
 * - current Claude versions additionally append `system/turn_duration`.
 *
 * Both may be present for the same turn, so consumers must deduplicate by the
 * durable turn identity. `tool_use` and `pause_turn` are explicitly excluded.
 * A client `tool_use` block also keeps the turn open when a provider stamps
 * the response with a terminal-looking stop reason.
 *
 * The two are not equally final. Claude Code writes one record per content
 * block and stamps every record with the MESSAGE's stop reason, so the thinking
 * block of a final message already carries `end_turn` while its text block, a
 * trailing API-error record and the Stop hooks are still to come. Only
 * `turn_duration` (see {@link isClaudeTurnDurationEvent}) is written after all
 * of them.
 */
export function isClaudeTurnTerminalEvent(ev: TranscriptEvent): boolean {
  if (!ev || typeof ev !== 'object' || isClaudeApiRequestBlob(ev) || (ev as any).isSidechain === true) return false;
  if (isClaudeTurnDurationEvent(ev)) return true;
  if (!hasTranscriptRole(ev, 'assistant')) return false;
  if (ev.isApiErrorMessage !== true && !isTranscriptRateLimitEvent(ev) && hasToolUseBlock(ev)) return false;
  const reason = ev.message?.stop_reason;
  return typeof reason === 'string'
    && reason.length > 0
    && reason !== 'tool_use'
    && reason !== 'pause_turn';
}

/** Claude Code's main-thread `system/turn_duration` record: the last record of
 *  a turn, written after its final content block, any API-error record and the
 *  Stop hooks. */
export function isClaudeTurnDurationEvent(ev: TranscriptEvent): boolean {
  return !!ev && typeof ev === 'object' && (ev as any).isSidechain !== true
    && ev.type === 'system' && ev.subtype === 'turn_duration';
}

/** Same bound and rationale as CLAUDE_MODEL_FALLBACK_SCAN_MAX_BYTES: the probe
 *  below runs synchronously at bridge baseline and must stay bounded. Only
 *  lines mentioning the marker are parsed. */
const TURN_DURATION_MARKER_PROBE_MAX_BYTES = 4 * 1024 * 1024;

/** Whether a transcript's recent history holds a `turn_duration` record, i.e.
 *  the CLI writing it closes every turn with that marker. Baseline cursors
 *  straight to EOF without parsing history, so without this probe the bridge
 *  queue would only learn it at the end of the first turn after a restart. */
export function transcriptShowsTurnDurationMarker(path: string): boolean {
  if (!path || !existsSync(path)) return false;
  let completeEnd: number;
  try { completeEnd = baselineJsonlCursor(path).newOffset; } catch { return false; }
  if (completeEnd <= 0) return false;
  try {
    return scanJsonlBackward(path, {
      endOffset: completeEnd,
      floor: Math.max(0, completeEnd - TURN_DURATION_MARKER_PROBE_MAX_BYTES),
      dropPartialAtFloor: true,
      onLine: (line) => {
        const text = line.toString('utf8');
        if (!text.includes('turn_duration')) return false;
        try { return isClaudeTurnDurationEvent(JSON.parse(text) as TranscriptEvent); } catch { return false; }
      },
    });
  } catch {
    return false;
  }
}

/** How much of a transcript's head transcriptHoldsConversation reads. Claude
 *  opens a file with a handful of small metadata records (mode,
 *  permission-mode, title, a file-history snapshot); the first conversation
 *  record follows within a few KB. */
const CONVERSATION_PROBE_MAX_BYTES = 256 * 1024;

/** Does the transcript hold a conversation `claude --resume` can open? Claude
 *  answers "No conversation found" for a file of metadata records alone — what
 *  a `--fork-session` child's file holds for its first moments (2.1.308) — and
 *  resumes one with a single user or assistant record. */
export function transcriptHoldsConversation(path: string): boolean {
  let found = false;
  scanJsonlFromOffset(path, 0, {
    endOffset: CONVERSATION_PROBE_MAX_BYTES,
    onLine: (line) => {
      if (found || !/"type":"(user|assistant)"/.test(line)) return;
      try {
        const type = (JSON.parse(line) as TranscriptEvent).type;
        found = type === 'user' || type === 'assistant';
      } catch { /* a foreign line */ }
    },
  });
  return found;
}

/** The launch-ack a background Agent/Task tool_result carries the moment it is
 *  dispatched: the tool call returns immediately with "launched"/"in the
 *  background" text and an `agentId:` line, and the real result only arrives
 *  later as a re-injected `<task-notification>`. Anchored on both markers so an
 *  ordinary synchronous tool_result that merely mentions "background" is not
 *  mistaken for an async dispatch. */
const BACKGROUND_LAUNCH_ACK_RE = /launched|in the background/i;
const BACKGROUND_LAUNCH_AGENT_ID_RE = /\bagentId:\s*(\S+)/;

/** Identify a background Agent/Task dispatch from an assistant event: returns
 *  the tool_use ids that dispatched async work. Empty when the event dispatched
 *  none. The launch-ack lives in the FOLLOWING user event's tool_result, so the
 *  caller pairs this with {@link backgroundTaskDispatchAcks}. */
export function backgroundTaskDispatchToolUseIds(ev: TranscriptEvent): string[] {
  if (!ev || isClaudeApiRequestBlob(ev) || (ev as any).isSidechain === true) return [];
  if (!hasTranscriptRole(ev, 'assistant')) return [];
  const content = ev.message?.content;
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const block of content as any[]) {
    if (block && block.type === 'tool_use' && typeof block.id === 'string'
      && (block.name === 'Agent' || block.name === 'Task')) {
      ids.push(block.id);
    }
  }
  return ids;
}

/** Read a background launch-ack out of a user event's tool_result blocks. Maps
 *  each async-dispatch tool_use_id to the durable agent id minted in its ack
 *  text (the id `<task-notification>` later reports under `<task-id>`). Only
 *  tool_results whose text carries BOTH the launch phrasing and an `agentId:`
 *  line qualify, so a synchronous tool result is never counted. */
export function backgroundTaskDispatchAcks(ev: TranscriptEvent): Array<{ toolUseId: string; agentId: string }> {
  if (!ev || isClaudeApiRequestBlob(ev) || (ev as any).isSidechain === true) return [];
  if (!hasTranscriptRole(ev, 'user')) return [];
  const content = ev.message?.content;
  if (!Array.isArray(content)) return [];
  const acks: Array<{ toolUseId: string; agentId: string }> = [];
  for (const block of content as any[]) {
    if (!block || block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
    const text = stringifyToolResultContent(block.content);
    if (!BACKGROUND_LAUNCH_ACK_RE.test(text)) continue;
    const m = BACKGROUND_LAUNCH_AGENT_ID_RE.exec(text);
    if (!m) continue;
    acks.push({ toolUseId: block.tool_use_id, agentId: m[1] });
  }
  return acks;
}

/** Text of a `<task-notification>` that Claude Code fed (or is about to feed)
 *  to the model as a turn input: the legacy `role:user` event (text in
 *  `message.content`) or the type-ahead `attachment(queued_command)` form (text
 *  in `attachment.prompt`, `commandMode:'task-notification'`) that current CLI
 *  builds write — mirroring {@link extractTurnStartText}. The payload must
 *  START WITH the tag — a tool_result that merely contains the literal string
 *  (e.g. grep over this source) is not one. */
function deliveredTaskNotificationText(ev: TranscriptEvent): string | undefined {
  if (isClaudeApiRequestBlob(ev)) return undefined;
  let text: string;
  if (ev.type === 'attachment' && ev.attachment?.type === 'queued_command') {
    const prompt = ev.attachment.prompt;
    text = typeof prompt === 'string' ? prompt : stringifyUserContent(prompt);
  } else {
    if (!hasTranscriptRole(ev, 'user')) return undefined;
    const raw = ev.message?.content;
    text = typeof raw === 'string'
      ? raw
      : Array.isArray(raw)
        ? (raw.find((b: any) => b && b.type === 'text' && typeof b.text === 'string')?.text ?? '')
        : '';
  }
  return text.trimStart().startsWith('<task-notification>') ? text : undefined;
}

/** {@link deliveredTaskNotificationText} plus the third on-disk shape: Claude
 *  Code's `queue-operation enqueue` record, written the instant a task stops.
 *  It is the only record of a stop the user made in the TUI's task dialog
 *  (Claude Code does not wake the model for those, so no delivered copy
 *  follows), and of a notice still queued when the CLI exited. */
function anyTaskNotificationText(ev: TranscriptEvent): string | undefined {
  if (ev.type === 'queue-operation') {
    return ev.operation === 'enqueue' && typeof ev.content === 'string'
      && ev.content.trimStart().startsWith('<task-notification>')
      ? ev.content
      : undefined;
  }
  return deliveredTaskNotificationText(ev);
}

/** Whitelist of `<status>` values that prove a background task has ended. */
const TERMINAL_TASK_NOTIFICATION_STATUSES = new Set([
  'completed',
  'failed',
  'killed',
  'stopped',
  'cancelled',
  'error',
]);

/** Recognises Claude Code's Monitor timeout/expiry markers (e.g.
 *  `[Monitor expired after 30m]` as a standalone result/summary/body tag, or
 *  `<summary>Monitor "watch CI" expired</summary>`) without matching ordinary
 *  log lines that merely quote `[Monitor expired]` or mention "expired". */
const MONITOR_EXPIRY_BRACKET_LINE_RE = /^\[\s*Monitor\s+(?:expired|timed\s+out|timeout)(?:\s+[^\]]*)?\]$/i;
const MONITOR_EXPIRY_SUMMARY_RE = /^Monitor(?:\s+(?:"[^"]*"|'[^']*'))?(?:\s*:)?\s+(?:has\s+)?(?:expired|timed\s+out)\b/i;

export function isTerminalTaskNotificationStatus(status: string | undefined): boolean {
  return status !== undefined && TERMINAL_TASK_NOTIFICATION_STATUSES.has(status.trim().toLowerCase());
}

/** Split a `<task-notification>` payload into outer envelope metadata and inner
 *  `<result>` body by matching from the FIRST `<result>` to the LAST `</result>`
 *  (or EOF if unclosed). Prevents monitored stdout containing literal `</result>`
 *  followed by `<status>` or `<task-id>` XML from breaking out into metadata. */
export function extractTaskNotificationParts(text: string): { metaText: string; resultText: string } {
  const openTag = '<result>';
  const closeTag = '</result>';
  const openIdx = text.indexOf(openTag);
  if (openIdx === -1) return { metaText: text, resultText: '' };
  const closeIdx = text.lastIndexOf(closeTag);
  if (closeIdx < openIdx) {
    return {
      metaText: text.slice(0, openIdx),
      resultText: text.slice(openIdx + openTag.length).trim(),
    };
  }
  return {
    metaText: text.slice(0, openIdx) + text.slice(closeIdx + closeTag.length),
    resultText: text.slice(openIdx + openTag.length, closeIdx).trim(),
  };
}

export function isMonitorExpiryNotificationParts(parts: { metaText: string; resultText: string }): boolean {
  if (parts.resultText && MONITOR_EXPIRY_BRACKET_LINE_RE.test(parts.resultText)) return true;
  const summary = /<summary>([\s\S]*?)<\/summary>/i.exec(parts.metaText)?.[1]?.trim();
  if (summary && (MONITOR_EXPIRY_SUMMARY_RE.test(summary) || MONITOR_EXPIRY_BRACKET_LINE_RE.test(summary))) {
    return true;
  }
  const bareBody = parts.metaText
    .replace(/<\/?task-notification>/gi, '')
    .replace(/<([a-z0-9_-]+)>[\s\S]*?<\/\1>/gi, '');
  for (const line of bareBody.split('\n')) {
    const trimmed = line.trim();
    if (trimmed && MONITOR_EXPIRY_BRACKET_LINE_RE.test(trimmed)) return true;
  }
  return false;
}

export interface ParsedTaskNotification {
  taskId: string;
  toolUseId?: string;
  /** Raw trimmed `<status>` tag when present and non-empty; omitted (never
   *  fabricated as `'completed'`) when `<status>` is absent or blank. */
  status?: string;
  /** True iff `<status>` matches the terminal whitelist
   *  (`completed | failed | killed | stopped | cancelled | error`). */
  hasTerminalStatus: boolean;
  /** True when the notification reports Monitor timeout/expiry
   *  (e.g. `[Monitor expired...]`), even without a `<status>` tag. */
  isMonitorExpiry: boolean;
}

/** Parse the envelope metadata without letting a <result> body spoof status or ids. */
function parseTaskNotificationText(text: string): ParsedTaskNotification | undefined {
  const parts = extractTaskNotificationParts(text);
  const taskId = /<task-id>([^<]+)<\/task-id>/.exec(parts.metaText)?.[1]?.trim();
  if (!taskId) return undefined;
  const toolUseId = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(parts.metaText)?.[1]?.trim();
  const status = /<status>([^<]*)<\/status>/.exec(parts.metaText)?.[1]?.trim() || undefined;
  return {
    taskId,
    ...(toolUseId ? { toolUseId } : {}),
    ...(status !== undefined ? { status } : {}),
    hasTerminalStatus: isTerminalTaskNotificationStatus(status),
    isMonitorExpiry: isMonitorExpiryNotificationParts(parts),
  };
}

/** A delivered `<task-notification>` (see {@link deliveredTaskNotificationText}).
 *  Status-less Monitor per-event notifications yield `status: undefined`,
 *  `hasTerminalStatus: false`, keeping them distinct from terminal notices. */
export function parseTaskNotification(ev: TranscriptEvent): ParsedTaskNotification | undefined {
  if (!ev) return undefined;
  const text = deliveredTaskNotificationText(ev);
  return text === undefined ? undefined : parseTaskNotificationText(text);
}

/** Parse every accepted on-disk notification shape, including queue-operation
 *  enqueue records. Unlike parseTaskNotification's delivered-only view, this
 *  also sees notices which were queued but never fed to the model. */
export function parseAnyTaskNotification(ev: TranscriptEvent): (ParsedTaskNotification & { fingerprint: string }) | undefined {
  if (!ev) return undefined;
  const text = anyTaskNotificationText(ev);
  if (text === undefined) return undefined;
  const parsed = parseTaskNotificationText(text);
  // The complete payload distinguishes runs with the same task/status but a new
  // result, and includes a native runId when Claude provides one. Hashing keeps
  // long result bodies out of long-lived per-session maps.
  return parsed ? { ...parsed, fingerprint: createHash('sha256').update(text).digest('hex') } : undefined;
}

export type BackgroundTaskKind = 'agent' | 'shell' | 'monitor';

export interface BackgroundTaskLaunch {
  taskId: string;
  kind: BackgroundTaskKind;
  /** Hard end Claude Code itself enforces (non-persistent Monitor timeout). */
  expiresAtMs?: number;
  /** For Monitor launches, whether the Monitor is persistent (`true`) or
   *  bounded by `timeoutMs` (`false`). Persistent Monitors must never be muted. */
  persistent?: boolean;
  /** A stopped agent started again (SendMessage), under its original id. */
  resumed?: true;
}

export function eventTimeMs(ev: TranscriptEvent): number | undefined {
  const ms = typeof ev.timestamp === 'string' ? Date.parse(ev.timestamp) : NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

/** Background work a main-thread tool_result just launched, read from Claude
 *  Code's structured `toolUseResult` (the launch-ack text is for the model and
 *  is not parsed here):
 *  - Agent `run_in_background` → `{ isAsync:true, status:'async_launched', agentId }`;
 *  - Workflow → `{ status:'async_launched', taskType:'local_workflow', taskId }`,
 *    tracked like an agent: it wakes the model when it finishes;
 *  - Bash `run_in_background` (or a command the user backgrounded) →
 *    `{ backgroundTaskId }`;
 *  - Monitor → `{ taskId, timeoutMs, persistent }`. A non-persistent Monitor
 *    expires after `timeoutMs` even if no end record is read, so it carries
 *    that deadline;
 *  - SendMessage to an agent that had stopped (2.1.322) →
 *    `{ success:true, message:'Resuming agent …', resumedAgentId, revivedAgentId }`:
 *    the agent runs again in the background under its original id, and its
 *    next stop is reported the same way. A message to an agent that is still
 *    running (`Message queued for delivery …`) changes nothing.
 *  The id is the one the task's `<task-notification>` later reports as `<task-id>`. */
export function backgroundTaskLaunches(ev: TranscriptEvent): BackgroundTaskLaunch[] {
  if (!ev || isClaudeApiRequestBlob(ev) || ev.isSidechain === true) return [];
  if (!hasTranscriptRole(ev, 'user')) return [];
  const r = ev.toolUseResult as Record<string, unknown> | undefined;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return [];
  if ((r.isAsync === true || r.status === 'async_launched') && typeof r.agentId === 'string' && r.agentId) {
    return [{ taskId: r.agentId, kind: 'agent' }];
  }
  if (r.status === 'async_launched' && r.taskType === 'local_workflow' && typeof r.taskId === 'string' && r.taskId) {
    return [{ taskId: r.taskId, kind: 'agent' }];
  }
  if (typeof r.backgroundTaskId === 'string' && r.backgroundTaskId) {
    return [{ taskId: r.backgroundTaskId, kind: 'shell' }];
  }
  if (typeof r.taskId === 'string' && r.taskId && typeof r.timeoutMs === 'number' && typeof r.persistent === 'boolean') {
    const at = eventTimeMs(ev);
    const expiresAtMs = !r.persistent && r.timeoutMs > 0 && at !== undefined ? at + r.timeoutMs : undefined;
    return [{
      taskId: r.taskId,
      kind: 'monitor',
      persistent: r.persistent,
      ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
    }];
  }
  const resumedAgentId = typeof r.resumedAgentId === 'string' && r.resumedAgentId ? r.resumedAgentId
    : typeof r.revivedAgentId === 'string' && r.revivedAgentId ? r.revivedAgentId : undefined;
  if (r.success !== false && resumedAgentId) {
    return [{ taskId: resumedAgentId, kind: 'agent', resumed: true }];
  }
  return [];
}

/** Background task ids an event proves have stopped:
 *  - a `<task-notification>` carrying a whitelisted terminal `<status>`
 *    (completed / failed / killed / stopped / cancelled / error) OR a Monitor
 *    expiry marker (`[Monitor expired...]`), in any of its three shapes. A
 *    resume-time orphan summary lists several `<task-id>` tags, so every one is
 *    taken. A Monitor's per-event notice has no terminal `<status>` and the
 *    Monitor keeps running;
 *  - a successful TaskStop result (`toolUseResult.task_id` + `task_type`).
 *    Stopping a shell this way usually writes no notification at all. */
export function backgroundTaskSettledIds(ev: TranscriptEvent): string[] {
  if (!ev || isClaudeApiRequestBlob(ev) || ev.isSidechain === true) return [];
  const text = anyTaskNotificationText(ev);
  if (text !== undefined) {
    const parts = extractTaskNotificationParts(text);
    const status = /<status>([^<]*)<\/status>/.exec(parts.metaText)?.[1]?.trim() || undefined;
    if (!isTerminalTaskNotificationStatus(status) && !isMonitorExpiryNotificationParts(parts)) return [];
    return [...parts.metaText.matchAll(/<task-id>([^<]+)<\/task-id>/g)].map(m => m[1].trim()).filter(Boolean);
  }
  const r = ev.toolUseResult as Record<string, unknown> | undefined;
  if (hasTranscriptRole(ev, 'user') && r && typeof r === 'object' && !Array.isArray(r)
    && typeof r.task_id === 'string' && r.task_id && typeof r.task_type === 'string') {
    return [r.task_id];
  }
  return [];
}

/** A session file created after the main turn ended stays far below this
 *  while its first background-task stops land in it. */
const SIBLING_STOP_SCAN_FRESH_MAX_BYTES = 4 * 1024 * 1024;
/** Upper bound on sibling transcript offset entries kept in memory. */
export const SIBLING_STOP_SCAN_OFFSETS_MAX = 256;

/** Stops of background tasks recorded in OTHER transcripts of the same project
 *  directory, written since `sinceMs`. After a /clear typed in the terminal,
 *  Claude writes into a new session file — including the stop of a task the
 *  old file launched — and the bridge may not have re-bound to it yet. Callers
 *  settle only the ids they track; task ids are unique, so another session's
 *  file cannot settle them. `offsets` (path → byte offset) is advanced in place
 *  so each file is read once; a large file first seen here is read from its end
 *  only (a session born after `sinceMs` is small, an unrelated busy one is not).
 *  Entries for removed files, `excludePath`, or files older than `sinceMs` are
 *  pruned so `offsets` does not retain stale keys across long sessions. */
export function backgroundTaskStopsInSiblingTranscripts(
  dir: string,
  excludePath: string,
  sinceMs: number,
  offsets: Map<string, number>,
): string[] {
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  const ids: string[] = [];
  const activePaths = new Set<string>();
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    const path = join(dir, name);
    if (path === excludePath) continue;
    let size: number;
    try {
      const st = statSync(path);
      if (st.mtimeMs < sinceMs) continue;
      size = st.size;
    } catch { continue; }
    activePaths.add(path);
    const from = offsets.get(path) ?? (size > SIBLING_STOP_SCAN_FRESH_MAX_BYTES ? size : 0);
    const result = drainTranscript(path, from);
    offsets.delete(path);
    offsets.set(path, result.newOffset);
    for (const ev of result.events) ids.push(...backgroundTaskSettledIds(ev));
  }
  for (const path of offsets.keys()) {
    if (!activePaths.has(path)) offsets.delete(path);
  }
  while (offsets.size > SIBLING_STOP_SCAN_OFFSETS_MAX) {
    const oldest = offsets.keys().next().value;
    if (oldest === undefined) break;
    offsets.delete(oldest);
  }
  return ids;
}

/** Claude Code >= 2.1.31x logs copied request messages as `type:"api-request-blob"`
 *  with no `uuid` or `timestamp`, carrying `message.role: "user" | "assistant"`.
 *  These are wire-level debug blobs, never conversation turn events. */
export function isClaudeApiRequestBlob(ev: TranscriptEvent | null | undefined): boolean {
  return !!ev && typeof ev === 'object' && ev.type === 'api-request-blob';
}

/** True when the main agent is (re)starting work: a real prompt (typed, or
 *  dequeued type-ahead), a scheduler fire, a delivered task notification, or a
 *  `queue-operation dequeue` (Claude Code took a queued item to run). */
export function isClaudeMainTurnStart(ev: TranscriptEvent | null | undefined): boolean {
  if (!ev || typeof ev !== 'object' || isClaudeApiRequestBlob(ev) || ev.isSidechain === true) return false;
  if (ev.type === 'queue-operation') return ev.operation === 'dequeue';
  return isMeaningfulUserEvent(ev)
    || isMeaningfulQueuedCommand(ev)
    || isScheduledTurnStartEvent(ev)
    || deliveredTaskNotificationText(ev) !== undefined;
}

export interface BackgroundTaskInfo {
  kind: BackgroundTaskKind;
  persistent?: boolean;
  expiresAtMs?: number;
}

export interface LiveBackgroundTaskSnapshot extends BackgroundTaskInfo {
  taskId: string;
}

interface TrackedBackgroundTask extends BackgroundTaskInfo {
  /** Value of `promptSeq` when launched — see {@link BackgroundTaskTracker.pendingTurnAgents}. */
  promptSeq: number;
  /** When this run started (its launch or resume was written). A stop written
   *  before it belongs to an earlier run of the same agent. */
  sinceMs?: number;
}

/** Live set of background work (Agent / Bash / Monitor) the main thread has
 *  launched and that has not stopped yet, folded from the transcript event
 *  stream, plus whether the main agent's own turn is open. The worker keeps one
 *  per session. Readings:
 *  - `pending()` — everything still running, i.e. what the TUI lists as
 *    background tasks.
 *  - `backgroundWait()` — `pending()` while the main turn has ended, else 0:
 *    the card's 「主回合已结束 · 后台子任务运行中（N）」. The turn is open from a
 *    turn start ({@link isClaudeMainTurnStart}) or any non-final main-thread
 *    assistant message, and ends at its terminal record
 *    ({@link isClaudeTurnTerminalEvent}), accounting for split tool responses.
 *    Claude Code keeps reporting itself busy over OSC 7501 while background
 *    work runs, so no idle edge marks the turn's end.
 *  - `pendingTurnAgents()` — background agents dispatched since the latest
 *    genuine prompt: the original gate that keeps the card `working` while the
 *    dispatching turn awaits them.
 *  A new prompt does NOT end the tasks themselves (Claude Code keeps them
 *  running and wakes the model when each stops). What bounds the set instead:
 *  every stop is recorded (see {@link backgroundTaskSettledIds}), a Monitor
 *  carries its own deadline, and {@link reset} runs when the CLI process is
 *  replaced, since its tasks die with it. State is id-keyed, not a bare counter,
 *  so a duplicate notification or a re-drained launch cannot double-count. */
/** Main-turn state of a {@link BackgroundTaskTracker} before the worker marks
 *  a write it may still hold back; see {@link BackgroundTaskTracker.restoreMainTurn}. */
export interface BackgroundMainTurnSnapshot {
  readonly seq: number;
  readonly open: boolean;
  readonly authoritativelyClosed: boolean;
  readonly toolResponseId: string | undefined;
}

/** FIFO caps on `BackgroundTaskTracker` bookkeeping collections so long-lived
 *  sessions cannot grow memory unboundedly across synchronous dispatches,
 *  orphan records, expired monitors, or many completed tasks. */
export const BACKGROUND_TASK_AWAITING_ACK_MAX = 256;
export const BACKGROUND_TASK_ACK_BY_TOOL_USE_MAX = 256;
export const BACKGROUND_TASK_SETTLED_MAX = 1024;
export const BACKGROUND_TASK_LIVE_MAX = 512;

export class BackgroundTaskTracker {
  private readonly live = new Map<string, TrackedBackgroundTask>();
  /** Ids already seen stopping, with the stop's time when known. A rotation
   *  re-drain can re-read a launch after its stop (/clear writes the stop into
   *  the NEW file); it must not revive it. Only a resume written after the stop
   *  does. */
  private readonly settled = new Map<string, number | undefined>();
  /** tool_use_id → agentId, so a dispatch seen before its ack can be paired. */
  private readonly ackByToolUse = new Map<string, string>();
  /** Dispatch tool_use ids awaiting their launch-ack (async not yet confirmed). */
  private readonly awaitingAck = new Set<string>();
  private promptSeq = 0;
  /** Bumped by every record that sets the main-turn state (a sidechain line,
   *  an api-request blob or a tool result does not), a main-turn note from a
   *  CLI's own records, and reset: anything newer than a main-turn snapshot. */
  private stateSeq = 0;
  /** Launches stamped earlier than this belong to a CLI process that is gone. */
  private liveSinceMs = 0;
  private mainTurnOpen = false;
  /** Split-response tool correlation (this PR): sticky message-id identity
   *  across the content blocks of one Claude response, reset at boundaries. */
  private toolResponseId: string | undefined;
  /** Master #4575: authoritative turn boundary (turn_duration / interrupt /
   *  halted Stop continuation) seen for the current segment. The provisional
   *  assistant end_turn does not set it, so the empty-output nudge can still
   *  reopen the main turn in the nudge-only window; a late nudge after a
   *  duration must not. */
  private mainTurnAuthoritativelyClosed = false;

  observe(ev: TranscriptEvent): void {
    if (!ev || isClaudeApiRequestBlob(ev) || ev.isSidechain === true) return;
    if (isClaudeUserInterruptEvent(ev) || isClaudeStopHookStoppedContinuationEvent(ev)) {
      this.stateSeq++;
      this.mainTurnOpen = false;
      this.toolResponseId = undefined;
      this.mainTurnAuthoritativelyClosed = true;
      for (const toolUseId of userToolResultIds(ev)) this.awaitingAck.delete(toolUseId);
      return;
    }
    const isPrompt = isMeaningfulUserEvent(ev) || isMeaningfulQueuedCommand(ev);
    let mainTurnRecord = true;
    if (isPrompt || isScheduledTurnStartEvent(ev) || isMainThreadApiRequestEvent(ev)) {
      this.toolResponseId = undefined;
      // A genuine new prompt / scheduled fire starts a fresh segment; an
      // api-request is a boundary but does not by itself clear the authoritative
      // close flag of the segment it belongs to.
      if (isPrompt || isScheduledTurnStartEvent(ev)) this.mainTurnAuthoritativelyClosed = false;
      this.mainTurnOpen = true;
    } else if (isClaudeMainTurnStart(ev) || isPeerQueuedCommand(ev)) {
      this.mainTurnOpen = true;
      this.mainTurnAuthoritativelyClosed = false;
    } else if (isClaudeStopHookContinuationEvent(ev)) {
      // A Stop-hook forced continuation (blocking feedback, continuation
      // attachment, or blocking summary) is a response boundary: drop the
      // pre-continuation split-response identity so a reused-id final closes
      // the main turn instead of sticking to the old tool response.
      this.toolResponseId = undefined;
      this.mainTurnOpen = true;
    } else if (isClaudeEmptyOutputContinuationEvent(ev)) {
      // Master #4575: the built-in empty-output nudge continues the same turn
      // only from a provisional end_turn (no authoritative duration yet). After
      // a duration/interrupt with no intervening provisional end the record
      // is late/replayed and must not clear backgroundWait; a tail orphan with
      // no boundary in window keeps the flag false and stays open.
      if (!this.mainTurnAuthoritativelyClosed) this.mainTurnOpen = true;
    } else if (isClaudeTurnDurationEvent(ev)) {
      this.toolResponseId = undefined;
      this.mainTurnOpen = false;
      this.mainTurnAuthoritativelyClosed = true;
    } else if (hasTranscriptRole(ev, 'assistant')) {
      this.toolResponseId = claudeToolResponseId(ev, this.toolResponseId);
      this.mainTurnOpen = this.toolResponseId !== undefined || !isClaudeTurnTerminalEvent(ev);
      // A terminal assistant record is a provisional end_turn unless it is a
      // duration marker (handled above). It is the anchor the empty-output
      // nudge reopens from, and clears a stale authoritative flag after an
      // older duration in a multi-turn / tail-truncated scan.
      if (isClaudeTurnTerminalEvent(ev)) this.mainTurnAuthoritativelyClosed = false;
    } else {
      mainTurnRecord = false;
    }
    // A record outside the main turn leaves an earlier snapshot current.
    if (mainTurnRecord) this.stateSeq++;
    if (isPrompt) {
      this.promptSeq++;
      for (const toolUseId of userToolResultIds(ev)) this.awaitingAck.delete(toolUseId);
      return;
    }
    const atMs = eventTimeMs(ev);
    const structuredLaunchIds = new Set<string>();
    for (const launch of backgroundTaskLaunches(ev)) {
      structuredLaunchIds.add(launch.taskId);
      this.launch(launch.taskId, launch.kind, {
        atMs,
        expiresAtMs: launch.expiresAtMs,
        persistent: launch.persistent,
        resumed: launch.resumed,
      });
    }
    // Builds that predate the structured `toolUseResult` are still recognised
    // from the dispatch tool_use + launch-ack text pair.
    for (const toolUseId of backgroundTaskDispatchToolUseIds(ev)) {
      const agentId = this.ackByToolUse.get(toolUseId);
      if (agentId) {
        this.ackByToolUse.delete(toolUseId);
        this.launch(agentId, 'agent', { atMs });
      } else {
        this.rememberAwaitingAck(toolUseId);
      }
    }
    for (const ack of backgroundTaskDispatchAcks(ev)) {
      if (this.awaitingAck.delete(ack.toolUseId)) {
        this.launch(ack.agentId, 'agent', { atMs });
      } else if (!structuredLaunchIds.has(ack.agentId)) {
        this.rememberAckByToolUse(ack.toolUseId, ack.agentId);
      }
    }
    // Clear synchronous Agent/Task calls (and structured launches without legacy
    // ack text) once their tool_result arrives so awaitingAck does not leak.
    for (const toolUseId of userToolResultIds(ev)) {
      this.awaitingAck.delete(toolUseId);
    }
    for (const id of backgroundTaskSettledIds(ev)) this.settle(id, atMs);
  }

  private rememberAwaitingAck(toolUseId: string): void {
    if (this.awaitingAck.has(toolUseId)) this.awaitingAck.delete(toolUseId);
    this.awaitingAck.add(toolUseId);
    while (this.awaitingAck.size > BACKGROUND_TASK_AWAITING_ACK_MAX) {
      const oldest = this.awaitingAck.values().next().value;
      if (oldest === undefined) break;
      this.awaitingAck.delete(oldest);
    }
  }

  private rememberAckByToolUse(toolUseId: string, agentId: string): void {
    if (this.ackByToolUse.has(toolUseId)) this.ackByToolUse.delete(toolUseId);
    this.ackByToolUse.set(toolUseId, agentId);
    while (this.ackByToolUse.size > BACKGROUND_TASK_ACK_BY_TOOL_USE_MAX) {
      const oldest = this.ackByToolUse.keys().next().value;
      if (oldest === undefined) break;
      this.ackByToolUse.delete(oldest);
    }
  }

  /** Record a running task. `atMs` is when the launch was written; one older
   *  than the current CLI process (see {@link reset}) is ignored. A `resumed`
   *  agent runs again after it stopped: it revives a settled id, but only when
   *  written after that stop (a re-drained resume is older than the next stop). */
  launch(taskId: string, kind: BackgroundTaskKind, opts: { atMs?: number; expiresAtMs?: number; persistent?: boolean; resumed?: boolean } = {}): void {
    if (opts.atMs !== undefined && opts.atMs < this.liveSinceMs) return;
    const running = this.live.get(taskId);
    if (running) {
      // Resumed again before its previous stop was read: this run is newer.
      if (opts.resumed && opts.atMs !== undefined && (running.sinceMs === undefined || opts.atMs > running.sinceMs)) {
        running.sinceMs = opts.atMs;
      }
      return;
    }
    if (this.settled.has(taskId)) {
      const stoppedAtMs = this.settled.get(taskId);
      if (!opts.resumed || opts.atMs === undefined || stoppedAtMs === undefined || opts.atMs <= stoppedAtMs) return;
      this.settled.delete(taskId);
    }
    this.live.set(taskId, {
      kind,
      promptSeq: this.promptSeq,
      ...(opts.persistent !== undefined ? { persistent: opts.persistent } : {}),
      ...(opts.expiresAtMs !== undefined ? { expiresAtMs: opts.expiresAtMs } : {}),
      ...(opts.atMs !== undefined ? { sinceMs: opts.atMs } : {}),
    });
    if (this.live.size > BACKGROUND_TASK_LIVE_MAX) {
      if (opts.atMs !== undefined) {
        for (const [id, task] of this.live) {
          if (id !== taskId && task.expiresAtMs !== undefined && task.expiresAtMs <= opts.atMs) {
            this.live.delete(id);
          }
        }
      }
      while (this.live.size > BACKGROUND_TASK_LIVE_MAX) {
        const oldest = this.live.keys().next().value;
        if (oldest === undefined) break;
        this.live.delete(oldest);
      }
    }
  }

  /** Record a task's stop, written at `atMs` when known. A stop written before
   *  the current run started ends an earlier run: an agent that finished while
   *  the main turn was still busy has that notice delivered at the next tool
   *  round, after the SendMessage that resumed it, under the earlier time. */
  settle(taskId: string, atMs?: number): void {
    const running = this.live.get(taskId);
    if (!(running?.sinceMs !== undefined && atMs !== undefined && atMs < running.sinceMs)) this.live.delete(taskId);
    const previous = this.settled.get(taskId);
    const nextAtMs = previous !== undefined && (atMs === undefined || previous > atMs) ? previous : atMs;
    if (this.settled.has(taskId)) this.settled.delete(taskId);
    this.settled.set(taskId, nextAtMs);
    while (this.settled.size > BACKGROUND_TASK_SETTLED_MAX) {
      const oldest = this.settled.keys().next().value;
      if (oldest === undefined) break;
      this.settled.delete(oldest);
    }
  }

  /** Background tasks still running at `nowMs`. */
  pending(nowMs = Date.now()): number {
    return this.liveTaskIds(nowMs).length;
  }

  /** Ids of the background tasks still running at `nowMs` (what
   *  {@link pending} counts). */
  liveTaskIds(nowMs = Date.now()): string[] {
    const ids: string[] = [];
    for (const [taskId, task] of this.live) {
      if (task.expiresAtMs === undefined || task.expiresAtMs > nowMs) ids.push(taskId);
    }
    return ids;
  }

  /** True when at least one non-persistent (`persistent === false`) Monitor is
   *  still live at `nowMs`. Used to keep the launching turn's held CoT bubble
   *  open while a suppressed Monitor micro-turn temporarily sets `mainTurnOpen`. */
  hasPendingNonPersistentMonitor(nowMs = Date.now()): boolean {
    for (const task of this.live.values()) {
      if (task.kind === 'monitor' && task.persistent === false
        && (task.expiresAtMs === undefined || task.expiresAtMs > nowMs)) {
        return true;
      }
    }
    return false;
  }

  /** Snapshot of all background tasks still live at `nowMs`, for seeding
   *  `BridgeTurnQueue` after a worker re-attach scan. */
  liveTasksSnapshot(nowMs = Date.now()): LiveBackgroundTaskSnapshot[] {
    const out: LiveBackgroundTaskSnapshot[] = [];
    for (const [taskId, task] of this.live) {
      if (task.expiresAtMs === undefined || task.expiresAtMs > nowMs) {
        out.push({
          taskId,
          kind: task.kind,
          ...(task.persistent !== undefined ? { persistent: task.persistent } : {}),
          ...(task.expiresAtMs !== undefined ? { expiresAtMs: task.expiresAtMs } : {}),
        });
      }
    }
    return out;
  }

  /** The CLI lifetime floor last passed to {@link reset}. */
  liveSinceMsValue(): number {
    return this.liveSinceMs;
  }

  /** Mark the main turn open or ended from a source other than a Claude
   *  transcript: input the worker is submitting (`workerWrite`), or another
   *  CLI's turn records. */
  noteMainTurn(open: boolean, opts: { workerWrite?: boolean } = {}): void {
    if (!opts.workerWrite) this.stateSeq++;
    this.mainTurnOpen = open;
    if (!open) this.toolResponseId = undefined;
    this.mainTurnAuthoritativelyClosed = !open;
  }

  mainTurnSnapshot(): BackgroundMainTurnSnapshot {
    return {
      seq: this.stateSeq,
      open: this.mainTurnOpen,
      authoritativelyClosed: this.mainTurnAuthoritativelyClosed,
      toolResponseId: this.toolResponseId,
    };
  }

  /** Undo the worker's own `noteMainTurn(true, { workerWrite: true })` for an
   *  input it then held back unwritten, so the closed-main-turn evidence it
   *  erased counts again. Any record observed since is authoritative and kept:
   *  returns false and changes nothing. */
  restoreMainTurn(snapshot: BackgroundMainTurnSnapshot): boolean {
    if (snapshot.seq !== this.stateSeq) return false;
    this.mainTurnOpen = snapshot.open;
    this.mainTurnAuthoritativelyClosed = snapshot.authoritativelyClosed;
    this.toolResponseId = snapshot.toolResponseId;
    return true;
  }

  /** Background tasks still running after the main turn has ended; 0 while
   *  the main agent itself is working. */
  backgroundWait(nowMs = Date.now()): number {
    return this.mainTurnOpen ? 0 : this.pending(nowMs);
  }

  /** Native main-turn state, independent of how many background tasks remain. */
  hasOpenMainTurn(): boolean { return this.mainTurnOpen; }

  /** Background agents dispatched since the latest genuine prompt. */
  pendingTurnAgents(): number {
    let n = 0;
    for (const task of this.live.values()) {
      if (task.kind === 'agent' && task.promptSeq === this.promptSeq) n++;
    }
    return n;
  }

  /** Forget everything: the CLI process was replaced, and its background work
   *  went with it. Launches stamped before `liveSinceMs` are ignored from now
   *  on (a resumed or re-drained transcript replays them). */
  reset(liveSinceMs = 0): void {
    this.stateSeq++;
    this.live.clear();
    this.settled.clear();
    this.ackByToolUse.clear();
    this.awaitingAck.clear();
    this.promptSeq = 0;
    this.liveSinceMs = liveSinceMs;
    this.mainTurnOpen = false;
    this.toolResponseId = undefined;
    this.mainTurnAuthoritativelyClosed = false;
  }
}

/** `querySource` of the main conversation's `api-request` records. */
const MAIN_THREAD_QUERY_SOURCE = 'repl_main_thread';
/** Transcript tail {@link ClaudeModelRequestClock.seedFromTail} reads: a
 *  busy session writes about this much in a few hours. */
const MODEL_REQUEST_CLOCK_SEED_BYTES = 4 * 1024 * 1024;

/**
 * When the main conversation's latest model request was served, read from its
 * transcript. The prompt cache lives from the START of the request that read
 * it (generation time counts against it), and only a request the model
 * answered read it; one rejected as overloaded or rate-limited did not. So:
 *  - an `api-request` record (`querySource:"repl_main_thread"`, Claude Code
 *    ≥2.1.304) gives a request's start. It is written as the request goes out,
 *    also for requests that then fail, so on its own it proves nothing;
 *  - the main-thread `assistant` record carrying real usage proves the request
 *    was served, and is credited with the start before it. Builds without
 *    `api-request` records credit the response's own time, the approximation
 *    the idle edge after a botmux turn already makes;
 *  - API-error and `<synthetic>` records, sidechains, and the content blobs
 *    (`api-request-blob`, whose `message.role` can be `assistant`) prove
 *    nothing. A sub-agent's or a fork's request does not read this prefix.
 * Two readings with different time anchors: every served request keeps the
 * cache warm FROM ITS START, whoever sent it; every response except those of
 * idle upkeep turns also means the session was in use AT ITS COMPLETION.
 * Keeping those anchors separate prevents a long generation from counting as
 * idle time. Idle upkeep is botmux's own prompt-cache keep-alive (recognised
 * by its tag) and a prompt a plugin injected (`origin.kind:"plugin"`, e.g. a
 * cache-keeping plugin's "stepping away" summary): keeping a session warm
 * must not look like using it.
 */
export class ClaudeModelRequestClock {
  /** Native Claude conversation every remembered timestamp belongs to. */
  private claudeSessionId = '';
  private requestStartMs: number | undefined;
  private servedMs: number | undefined;
  private activityAtMs: number | undefined;
  private turnOpen = false;
  /** The open turn is idle upkeep. Unknown (a worker attached mid-turn, a
   *  turn whose start no record marks) counts as activity: errs toward not
   *  compacting. */
  private upkeepTurn = false;
  /** Start of the last request credited to upkeep: later records of that same
   *  request (a response split over several records) stay upkeep after its
   *  turn has ended. */
  private upkeepRequestStartMs: number | undefined;

  get boundClaudeSessionId(): string {
    return this.claudeSessionId;
  }

  /** Rebind to another native conversation. Request and response timestamps
   *  from the old transcript say nothing about this one's cache or activity;
   *  carrying them over can make a cold `/resume` target look freshly read. */
  bind(claudeSessionId: string): boolean {
    if (claudeSessionId === this.claudeSessionId) return false;
    this.claudeSessionId = claudeSessionId;
    this.requestStartMs = undefined;
    this.servedMs = undefined;
    this.activityAtMs = undefined;
    this.turnOpen = false;
    this.upkeepTurn = false;
    this.upkeepRequestStartMs = undefined;
    return true;
  }

  observe(ev: TranscriptEvent): void {
    if (!ev || typeof ev !== 'object' || isClaudeApiRequestBlob(ev) || ev.isSidechain === true) return;
    if (ev.type !== 'queue-operation' && isClaudeMainTurnStart(ev)) {
      const upkeep = isIdleUpkeepTurnStart(ev);
      // Upkeep folded into a running turn does not take that turn over.
      this.upkeepTurn = upkeep && (!this.turnOpen || this.upkeepTurn);
      this.turnOpen = true;
      return;
    }
    if (isPeerQueuedCommand(ev)) {
      // Peer input can fold into an upkeep turn or wake the main thread after
      // an idle edge. Either way its model work is real activity; only the
      // human prompt sequence and Lark attribution stay unchanged.
      this.turnOpen = true;
      this.upkeepTurn = false;
      return;
    }
    if (isMidTurnAbsorbedQueuedCommand(ev)) {
      // Someone's input folded into the running turn: it is real work now.
      this.upkeepTurn = false;
      return;
    }
    if (ev.type === 'api-request') {
      const at = ev.querySource === MAIN_THREAD_QUERY_SOURCE ? eventTimeMs(ev) : undefined;
      if (at !== undefined) this.requestStartMs = at;
      return;
    }
    const served = this.servedRequest(ev);
    if (served !== undefined) {
      // Cache TTL starts at the request; activity starts at the response. A
      // long generation keeps the screen busy and must not also count as idle.
      if (this.servedMs === undefined || served.startedAt > this.servedMs) this.servedMs = served.startedAt;
      if (this.upkeepTurn || served.startedAt === this.upkeepRequestStartMs) {
        this.upkeepRequestStartMs = served.startedAt;
      } else if (this.activityAtMs === undefined || served.completedAt > this.activityAtMs) {
        this.activityAtMs = served.completedAt;
      }
    }
    if (isClaudeTurnTerminalEvent(ev) || isClaudeUserInterruptEvent(ev)) {
      // Whatever the next turn is, nothing here says it is upkeep: a slash
      // command typed in the terminal writes no record that starts a turn.
      this.turnOpen = false;
      this.upkeepTurn = false;
    }
  }

  /** Start and completion of a main-thread assistant record that proves a
   *  served request; undefined for any other record. */
  private servedRequest(ev: TranscriptEvent): { startedAt: number; completedAt: number } | undefined {
    if (ev.type !== 'assistant' || ev.isApiErrorMessage === true || isSyntheticAssistantRecord(ev)) return undefined;
    const usage = ev.message?.usage;
    const tokens = (usage?.input_tokens ?? 0) + (usage?.cache_read_input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0);
    if (!(tokens > 0)) return undefined;
    const completedAt = eventTimeMs(ev);
    if (completedAt === undefined) return undefined;
    const startedAt = this.requestStartMs !== undefined && this.requestStartMs <= completedAt
      ? this.requestStartMs
      : completedAt;
    return { startedAt, completedAt };
  }

  /**
   * Read the last `maxBytes` of a transcript the caller is about to follow
   * from its end (a worker starting after a daemon restart, a resume), so
   * the clock does not start out knowing nothing. Its requests are as real
   * as live ones; a partial first line is skipped.
   */
  seedFromTail(path: string, maxBytes = MODEL_REQUEST_CLOCK_SEED_BYTES): void {
    const size = statSync(path).size;
    for (const ev of drainTranscript(path, Math.max(0, size - maxBytes)).events) this.observe(ev);
  }

  /** Start (epoch ms) of the latest served request seen; undefined until one. */
  lastServedAt(): number | undefined {
    return this.servedMs;
  }

  /** Completion of the latest served response that was not idle upkeep. This
   *  is deliberately later than its request start: response-generation time
   *  is busy time, not idle time. */
  lastActivityAt(): number | undefined {
    return this.activityAtMs;
  }
}

/** A turn start that only keeps an idle session warm: botmux's own keep-alive
 *  (typed, so stamped as a person's prompt, but tagged) or a plugin's prompt. */
function isIdleUpkeepTurnStart(ev: TranscriptEvent): boolean {
  return ev.origin?.kind === 'plugin'
    || extractTurnStartText(ev).trimStart().startsWith(PROMPT_CACHE_KEEPALIVE_TAG);
}

/** Extract the user-typed prompt text for a "turn start" event — works for
 *  both legacy `role:user` events (text in `message.content`) and the
 *  type-ahead `attachment(queued_command)` form (text in `attachment.prompt`).
 *  Returns '' when neither shape carries usable content. Used at three
 *  layers: BridgeTurnQueue.ingest (fingerprint-match the right pending Lark
 *  turn), worker emit (local-turn user-text resolution), and tests. */
export function extractTurnStartText(ev: TranscriptEvent | null | undefined): string {
  if (!ev || typeof ev !== 'object') return '';
  if (ev.type === 'attachment' && ev.attachment?.type === 'queued_command') {
    const prompt = ev.attachment.prompt;
    if (typeof prompt === 'string') return prompt;
    return stringifyUserContent(prompt);
  }
  return stringifyUserContent(ev.message?.content);
}

export interface DrainResult {
  events: TranscriptEvent[];
  /** Actual byte origin and file identity for a live cross-poll ordering proof. */
  appendStream?: { start: number; fileIdentity: string };
  /** Byte offset to pass back on the next drain. */
  newOffset: number;
  /** Trailing partial line (no newline yet) — kept so the next drain can
   *  prepend it. Internal helper for chained drains; callers usually only
   *  need to remember `newOffset`. */
  pendingTail: string;
}

/**
 * Read everything from `path` starting at `fromOffset` and return parsed
 * JSONL events plus the new file offset.
 *
 * - Returns `{ events: [], newOffset: 0, pendingTail: '' }` if the file
 *   doesn't exist (caller treats this as "nothing yet").
 * - Detects truncation (size < fromOffset): resets to 0 and re-drains so a
 *   rotated/cleared transcript doesn't silently swallow new lines.
 * - Skips malformed JSON lines (logs nothing — robustness over noise).
 * - The trailing partial line (no `\n` yet) is *not* parsed and *not*
 *   counted toward `newOffset`, so the next drain re-reads it.
 */
export function drainTranscript(
  path: string,
  fromOffset: number,
  trackFileIdentity = false,
): DrainResult {
  // Truncated/rotated (size < fromOffset) re-reads from the top.
  const step = beginJsonlDrain(path, fromOffset, { trackFileIdentity });
  if (step.kind === 'skip') return { events: [], newOffset: step.newOffset, pendingTail: '' };
  const { start, fileIdentity } = step.window;
  const appendStream = fileIdentity ? { start, fileIdentity } : undefined;
  if (step.kind === 'idle') {
    return { events: [], newOffset: step.newOffset, pendingTail: '', ...(appendStream ? { appendStream } : {}) };
  }
  // Anything after the last '\n' is a partial line we shouldn't commit yet:
  // it stays out of `newOffset` so the next drain re-reads it.
  const { completeText, pendingTail, newOffset } = step.window;

  const events: TranscriptEvent[] = [];
  for (const line of completeText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object') events.push(obj as TranscriptEvent);
    } catch {
      // Malformed line — skip silently. Claude Code's writer is atomic per
      // line, so this means a debug/non-JSON line snuck in; not our concern.
    }
  }
  return { events, newOffset, pendingTail, ...(appendStream ? { appendStream } : {}) };
}

/**
 * Filter to assistant text events. Returns only events where:
 *   - type === 'assistant' OR message.role === 'assistant'
 *   - content has at least one text block
 *   - uuid is present
 *
 * Sub-agent / sidechain events (isSidechain === true) are excluded so that
 * spawn-internal Task agent chatter doesn't leak to Lark.
 */
export function pickAssistantTextEvents(events: TranscriptEvent[]): TranscriptEvent[] {
  return events.filter(e => {
    if (!e || typeof e !== 'object' || isClaudeApiRequestBlob(e)) return false;
    if ((e as any).isSidechain === true) return false;
    // API-error lines are execution metadata rather than assistant answers.
    // The bridge emits a structured terminal outcome (or the existing limited
    // state) and daemon-owned recovery/attention provides user visibility.
    if (e.isApiErrorMessage === true || isTranscriptRateLimitEvent(e)) return false;
    if (!hasTranscriptRole(e, 'assistant')) return false;
    if (!e.uuid) return false;
    const content = e.message?.content;
    if (!content) return false;
    if (typeof content === 'string') return content.length > 0;
    if (Array.isArray(content)) return content.some(b => b && b.type === 'text' && typeof b.text === 'string' && b.text.length > 0);
    return false;
  });
}

/**
 * Extract the visible text from one assistant event. Walks all `type:'text'`
 * blocks in `message.content` (or the bare string) and joins them with
 * blank lines. Returns '' if no text blocks.
 */
export function extractAssistantText(event: TranscriptEvent): string {
  const content = event.message?.content;
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
      parts.push(block.text);
    }
  }
  return parts.join('\n\n');
}

/** Per-entry truncation caps for the CoT tool timeline. Tool args (Write
 *  contents, long prompts) and results (file reads, command output) can be
 *  hundreds of KB — the bubble only needs a recognisable preview.
 *  args 截断不再影响气泡标题：标题用的 `subject` 在截断之前从完整 input 上
 *  单独提取（见 extractCotEntries）。 */
const COT_TOOL_ARGS_MAX_CHARS = 600;
const COT_TOOL_RESULT_MAX_CHARS = 800;

function truncateForCot(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** One node of the native CoT message. Mirrors `CotEntry` in types.ts —
 *  redeclared structurally here to keep this module dependency-free. */
export type TranscriptCotEntry =
  | { kind: 'thinking'; text: string }
  /** Interim assistant narration (a `text` block that is not the turn's
   *  closing answer). Kept distinct from `thinking`: see CotEntry. */
  | { kind: 'text'; text: string }
  | {
    kind: 'tool_call'; id: string; name: string; args: string;
    /** 截断前从完整 input 提取的单行主题（≤1000）；无可用字段时不带此键。 */
    subject?: string;
  }
  | { kind: 'tool_result'; id: string; result: string; failed?: true };

/** Flatten a tool_result block's content (string, or array of text blocks)
 *  to a display string. Non-text blocks (images) are skipped. */
function stringifyToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b: any) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b: any) => b.text)
    .join('\n');
}

/**
 * Extract the CoT (thinking process) entries from one transcript event, in
 * content-block order:
 *   - assistant events → `thinking` blocks, `text` blocks and `tool_use`
 *     blocks (id + name + JSON-stringified input, truncated);
 *   - user events → `tool_result` blocks (tool_use_id + flattened text,
 *     truncated).
 * Returns [] for events carrying neither. Sidechain / error filtering is the
 * caller's job (bridge-turn-queue applies it before attribution).
 *
 * `text` blocks are the model's mid-turn narration. They are deliberately
 * INCLUDED even though the turn's closing answer is a `text` block too: the
 * transcript is consumed as a stream, so "is this the last one" is not
 * knowable at extraction time, and a bubble that repeats the final answer at
 * its tail is far cheaper than one that silently drops every interim line —
 * without them a turn with extended thinking off (Claude Code's default)
 * renders as a bare row of tool nodes. Per-entry length is left uncapped like
 * `thinking`; the worker's accumulated cap bounds the payload.
 */
export function extractCotEntries(event: TranscriptEvent): TranscriptCotEntry[] {
  const content = event.message?.content;
  if (!Array.isArray(content)) return [];
  const entries: TranscriptCotEntry[] = [];
  for (const block of content as any[]) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.length > 0) {
      entries.push({ kind: 'thinking', text: block.thinking });
    } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0) {
      entries.push({ kind: 'text', text: block.text });
    } else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
      // 主题必须在 stringify + 截断之前从对象上取：截断后的 JSON 解析不出来。
      const subject = boundSubjectForTransport(subjectFromInputObject(block.input));
      let args = '';
      try { args = block.input === undefined ? '' : JSON.stringify(block.input); } catch { /* unserialisable input — show none */ }
      entries.push({
        kind: 'tool_call', id: block.id, name: block.name,
        args: truncateForCot(args, COT_TOOL_ARGS_MAX_CHARS),
        ...(subject ? { subject } : {}),
      });
    } else if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
      const result = stringifyToolResultContent(block.content);
      entries.push({
        kind: 'tool_result', id: block.tool_use_id, result: truncateForCot(result, COT_TOOL_RESULT_MAX_CHARS),
        ...(block.is_error === true ? { failed: true as const } : {}),
      });
    }
  }
  return entries;
}

/**
 * Buffers trailing `text` blocks per Claude turn so only mid-turn narration
 * (proved by a subsequent tool call, tool result, or thinking block) enters
 * the CoT channel, while the closing answer text stays exclusively in the
 * final reply card instead of duplicating as exposed CoT text right above it.
 *
 * Claude Code frequently emits each content block (`text`, `tool_use`, …) on
 * its own JSONL line, so a single `extractCotEntries(event)` call cannot tell
 * whether a `text` block is narration or the closing answer. Holding trailing
 * `text` until the next non-`text` entry in the same turn preserves exact
 * transcript order with zero latency when a tool call follows, and silently
 * drops the closing answer when the turn ends.
 */
export class ClaudeCotNarrationBuffer {
  private turnKey: string | undefined;
  private pending: TranscriptCotEntry[] = [];

  push(turnKey: string, entries: readonly TranscriptCotEntry[]): TranscriptCotEntry[] {
    if (this.turnKey !== turnKey) {
      this.turnKey = turnKey;
      this.pending = [];
    }
    const out: TranscriptCotEntry[] = [];
    for (const entry of entries) {
      if (entry.kind === 'text') {
        this.pending.push(entry);
      } else {
        if (this.pending.length > 0) {
          out.push(...this.pending);
          this.pending = [];
        }
        out.push(entry);
      }
    }
    return out;
  }

  clear(turnKey?: string): void {
    if (turnKey === undefined || this.turnKey === turnKey) {
      this.turnKey = undefined;
      this.pending = [];
    }
  }
}

/** Convenience: filter+extract a list of events into a single concatenated string. */
export function joinAssistantText(events: TranscriptEvent[]): string {
  return pickAssistantTextEvents(events)
    .map(extractAssistantText)
    .filter(s => s.length > 0)
    .join('\n\n');
}

function hasToolUseBlock(ev: TranscriptEvent): boolean {
  const content = ev.message?.content;
  return Array.isArray(content) && content.some(b => b && (b as any).type === 'tool_use');
}

/** For successive blocks of a main-thread assistant response, remember its
 *  ID once a client tool call has appeared. A different response displaces it. */
export function claudeToolResponseId(ev: TranscriptEvent, previousId: string | undefined): string | undefined {
  const id = ev.message?.id;
  if (typeof id !== 'string' || id.length === 0 || !hasTranscriptRole(ev, 'assistant')
    || ev.isApiErrorMessage === true || ev.isSidechain === true || isTranscriptRateLimitEvent(ev)) return undefined;
  return id === previousId || hasToolUseBlock(ev) ? id : undefined;
}

/**
 * The turn's FINAL answer: the contiguous run of this turn's assistant-text
 * events after its last tool_use. A long agentic turn writes many interim
 * narration blocks between tool calls; joining them all (joinAssistantText)
 * makes the fallback both post a narration collage AND look "materially
 * longer" than the model's own explicit `botmux send`, defeating the
 * bridge-fallback gate. Walking back from the turn's last text event until a
 * tool_use / tool_result boundary yields just the closing answer.
 *
 * Crossed (not boundaries): thinking-only assistant lines and non-message
 * meta lines (`last-prompt`, `ai-title`, system, attachments) — Claude Code
 * interleaves these freely inside a closing answer. Events from other turns
 * never contribute: only uuids in `turnAssistantUuids` are collected.
 * Returns '' for a turn with no text after its last tool_use (nothing worth
 * falling back with — e.g. the turn ended in a `botmux send` call).
 *
 * `opts.isHousekeepingToolUse` (transcript-delivery sessions only): Claude
 * Code's auto-memory step can run AFTER the answer — answer text, memory file
 * writes, then a short postscript ("I also saved two notes…"). The plain walk
 * stops at those writes and returns only the postscript, so the answer never
 * reaches Lark. When the tool calls separating the trailing run from the text
 * before it are all housekeeping, that earlier run is the answer if it is
 * substantive and longer than the trailing one; the usual shape — a one-line
 * "saving memory" note before the writes and the real answer after them —
 * keeps the trailing run alone. A trailing run that `opts.endsWithSentinel`
 * flags is returned as is: the model declared its output complete there.
 */
export function trailingAssistantText(
  events: TranscriptEvent[],
  turnAssistantUuids: readonly string[],
  opts: TrailingAnswerOptions = {},
): string {
  if (turnAssistantUuids.length === 0) return '';
  const uuids = new Set(turnAssistantUuids);
  const lastUuid = turnAssistantUuids[turnAssistantUuids.length - 1];
  let end = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.uuid === lastUuid) { end = i; break; }
  }
  if (end === -1) return '';
  // The turn must actually END in text: if an assistant tool_use line or an
  // un-halted Stop-hook continuation follows the last text event (before the
  // turn's duration marker or any next-turn boundary), there is no final answer
  // to fall back with — never leak a draft that a Stop hook already rejected.
  const lastIsProvisionalTerminal = isClaudeTurnTerminalEvent(events[end]!);
  let stopHookContinued = false;
  for (let i = end + 1; i < events.length; i++) {
    const ev = events[i];
    if (!ev || typeof ev !== 'object' || isClaudeApiRequestBlob(ev)) continue;
    if (isClaudeTurnDurationEvent(ev)
      || isMeaningfulQueuedCommand(ev)
      || isScheduledTurnStartEvent(ev)) break;
    if (hasTranscriptRole(ev, 'user')
      && (isMeaningfulUserEvent(ev) || isClaudeUserInterruptEvent(ev) || isSyntheticUserPrefixEvent(ev))) break;
    if (hasTranscriptRole(ev, 'assistant') && hasToolUseBlock(ev)) return '';
    if (isClaudeStopHookStoppedContinuationEvent(ev)) {
      stopHookContinued = false;
    } else if (isClaudeStopHookContinuationEvent(ev)
      || (lastIsProvisionalTerminal && isMainThreadApiRequestEvent(ev))) {
      stopHookContinued = true;
    }
  }
  if (stopHookContinued) return '';
  const { run, boundary } = collectTrailingTextRun(events, end, uuids);
  const trailing = joinAssistantText(run);
  if (!opts.isHousekeepingToolUse || !trailing || opts.endsWithSentinel?.(trailing)) return trailing;
  const answer = textBeforeHousekeeping(events, boundary, uuids, opts.isHousekeepingToolUse);
  return answer.length >= HOUSEKEEPING_ANSWER_MIN_CHARS && answer.length > trailing.length
    ? `${answer}\n\n${trailing}`
    : trailing;
}

/** Below this the text before housekeeping writes is a narration note
 *  ("saving memory first"), not an answer. Longer notes exist but precede a
 *  still longer answer, which the length comparison already keeps alone. */
const HOUSEKEEPING_ANSWER_MIN_CHARS = 200;

export interface TrailingAnswerOptions {
  /** tool_use blocks that are bookkeeping rather than work, e.g. Claude Code's
   *  own memory writes ({@link isClaudeMemoryToolUse}). */
  isHousekeepingToolUse?: (block: { name?: unknown; input?: unknown }) => boolean;
  /** The trailing text ends with the nothing-to-send sentinel line. */
  endsWithSentinel?: (text: string) => boolean;
}

/**
 * The reply to a message Claude Code folded into the running turn (the
 * `attachment(queued_command)` record shown to the model as a mid-turn system
 * reminder). That input has no turn of its own, so whatever the model says in
 * response lands inside the host turn — and it may say it only in a thinking
 * summary, which the CLI displays inline (`⏺ … · summary`) but the host
 * turn's reply leaves out.
 *
 * Fed the records that follow the fold in transcript order — live as the
 * worker reads them, or all at once by {@link absorbedInputReplyText} — it
 * keeps the first output: the run of non-empty `text` / `thinking` blocks
 * that starts with the first one and ends at the next tool call. Text wins
 * when the run has any; otherwise the thinking summary is the answer.
 * Sidechain and API-error records never contribute. Another folded input
 * ends the run too: what the model writes after it answers that one.
 */
export class AbsorbedReplyCollector {
  private readonly run: Array<{ kind: 'text' | 'thinking'; text: string; uuid: string }> = [];
  private complete = false;
  /** firstResponseOnly: set once a response that wrote output has ended. */
  private endedResponse: { messageId: unknown } | undefined;

  /** `firstResponseOnly`: only the model's first response to the input counts.
   *  A tool call before any output ends the run empty (the model went back to
   *  its own work); a server-run tool counts, and so does any block other than
   *  text or thinking. The run ends with that response: whatever follows it
   *  (a Stop-hook continuation, another nudge) is not part of the answer. */
  constructor(private readonly opts: { firstResponseOnly?: boolean } = {}) {}

  /** Feed the next record. Returns true once the reply is complete — output
   *  was written and the model then called a tool, or the turn ended
   *  (`turn_duration`, the next real user prompt), or another input was folded
   *  in — and keeps returning true; records fed after that are ignored. */
  feed(ev: TranscriptEvent): boolean {
    if (this.complete) return true;
    if (!ev || typeof ev !== 'object' || isClaudeApiRequestBlob(ev) || (ev as any).isSidechain === true) return false;
    // Claude Code ≥ 2.1.31x writes an `api-request-blob` (a copy of the
    // request's user content: role "user", no uuid) between a folded input and
    // the model's answer to it. Read only uuid records, as the bridge queue
    // does, or that copy passes for the next user prompt.
    if (!ev.uuid) return false;
    if (isClaudeTurnDurationEvent(ev) || isMeaningfulUserEvent(ev) || isClaudeUserInterruptEvent(ev) || isFoldedQueuedCommandBoundary(ev)) {
      return (this.complete = true);
    }
    // Claude Code writes each block of one response as its own record, all
    // carrying that response's id and stop_reason: only those may follow.
    if (this.endedResponse && !(hasTranscriptRole(ev, 'assistant')
      && ev.message?.id !== undefined && ev.message.id === this.endedResponse.messageId)) {
      return (this.complete = true);
    }
    if (!hasTranscriptRole(ev, 'assistant') || !ev.uuid) return false;
    if (ev.isApiErrorMessage === true || isSyntheticNoModelReplyEvent(ev)) return false;
    const content = ev.message?.content;
    if (!Array.isArray(content)) return false;
    for (const block of content as any[]) {
      if (!block || typeof block !== 'object') continue;
      // firstResponseOnly guards a private turn: any block but the model's
      // own words is a tool boundary — a server-run tool (`server_tool_use`,
      // `mcp_tool_use`), its result, or a type not known here.
      if (block.type === 'tool_use' || (this.opts.firstResponseOnly === true
        && block.type !== 'text' && block.type !== 'thinking' && block.type !== 'redacted_thinking')) {
        if (this.run.length > 0 || this.opts.firstResponseOnly === true) this.complete = true;
        return this.complete;
      }
      const text = block.type === 'text' ? block.text : block.type === 'thinking' ? block.thinking : undefined;
      if (typeof text === 'string' && text.trim().length > 0) {
        this.run.push({ kind: block.type, text: text.trim(), uuid: ev.uuid });
      }
    }
    const stop = ev.message?.stop_reason;
    if (this.opts.firstResponseOnly === true && this.run.length > 0 && typeof stop === 'string' && stop !== 'tool_use') {
      this.endedResponse = { messageId: ev.message?.id };
    }
    return false;
  }

  /** The reply collected so far, undefined while nothing was said;
   *  `lastUuid` is the uuid of the last block used, `source` the kind of
   *  block it came from. */
  reply(): AbsorbedInputReply | undefined {
    const texts = this.run.filter(part => part.kind === 'text');
    const picked = texts.length > 0 ? texts : this.run;
    if (picked.length === 0) return undefined;
    return {
      text: picked.map(part => part.text).join('\n\n'),
      lastUuid: picked[picked.length - 1].uuid,
      uuids: [...new Set(picked.map(part => part.uuid))],
      source: texts.length > 0 ? 'text' : 'thinking',
    };
  }
}

/** The reply to a folded input. `source: 'thinking'` means the model said it
 *  only in a thinking summary — possibly a plan rather than an answer, and
 *  content a bot with its thinking display off does not show. `uuids` are
 *  the records it was read from, in transcript order. */
export interface AbsorbedInputReply {
  text: string;
  lastUuid: string;
  uuids: string[];
  source: 'text' | 'thinking';
}

/** Longest folded-turn reply the daemon posts whole; a longer one is cut in
 *  its card. The worker leaves only a reply posted whole out of the host
 *  turn's final. */
export const ABSORBED_REPLY_MAX_CHARS = 6_000;

/** {@link AbsorbedReplyCollector} over a whole transcript: the reply to the
 *  input folded in at the record `absorbedAtUuid`, read up to the end of the
 *  turn that absorbed it. Undefined when that record is not in `events` or
 *  nothing was said after it. */
export function absorbedInputReplyText(
  events: readonly TranscriptEvent[],
  absorbedAtUuid: string,
  opts: { firstResponseOnly?: boolean } = {},
): AbsorbedInputReply | undefined {
  const start = events.findIndex(ev => ev?.uuid === absorbedAtUuid);
  if (start < 0) return undefined;
  const collector = new AbsorbedReplyCollector(opts);
  for (let i = start + 1; i < events.length && !collector.feed(events[i]); i++) { /* feed until complete */ }
  return collector.reply();
}

/** Walk back from `end` over this turn's contiguous assistant-text run.
 *  `boundary` is the index of the tool_use / user event that ended the walk
 *  (-1 when it reached the start of the transcript). */
function collectTrailingTextRun(
  events: TranscriptEvent[],
  end: number,
  uuids: ReadonlySet<string>,
): { run: TranscriptEvent[]; boundary: number } {
  const run: TranscriptEvent[] = [];
  let sawApiRequest = false;
  for (let i = end; i >= 0; i--) {
    const ev = events[i];
    if (!ev || typeof ev !== 'object' || isClaudeApiRequestBlob(ev)) continue;
    if (isMainThreadApiRequestEvent(ev)) {
      sawApiRequest = true;
      continue;
    }
    if (hasTranscriptRole(ev, 'assistant')) {
      if (hasToolUseBlock(ev)) return { run, boundary: i };
      if (sawApiRequest && isClaudeTurnTerminalEvent(ev)) return { run, boundary: i };
      if (ev.uuid && uuids.has(ev.uuid)) { run.unshift(ev); continue; }
      // Thinking-only / non-turn assistant lines: cross unless they belong to
      // a DIFFERENT turn's visible text (then we've walked past our turn).
      if (pickAssistantTextEvents([ev]).length > 0) return { run, boundary: i };
      continue;
    }
    if (hasTranscriptRole(ev, 'user')) return { run, boundary: i };
    if (isClaudeStopHookContinuationEvent(ev) || isClaudeStopHookSummaryEvent(ev)) return { run, boundary: i };
    // system / attachment / meta lines (last-prompt, ai-title, …): cross.
  }
  return { run, boundary: -1 };
}

/** The turn's text run that directly precedes a run of housekeeping-only tool
 *  calls ending at `boundary`. '' unless every tool call crossed is
 *  housekeeping, every tool_result crossed answers one of them, and the run
 *  belongs to this turn. */
function textBeforeHousekeeping(
  events: TranscriptEvent[],
  boundary: number,
  uuids: ReadonlySet<string>,
  isHousekeeping: (block: { name?: unknown; input?: unknown }) => boolean,
): string {
  const toolUseIds = new Set<string>();
  const toolResultIds: string[] = [];
  let i = boundary;
  for (; i >= 0; i--) {
    const ev = events[i];
    if (!ev || typeof ev !== 'object' || isClaudeApiRequestBlob(ev)) continue;
    const content = Array.isArray(ev.message?.content) ? ev.message.content as any[] : [];
    if (hasTranscriptRole(ev, 'assistant')) {
      const hasText = pickAssistantTextEvents([ev]).length > 0;
      const uses = content.filter(b => b?.type === 'tool_use');
      if (uses.length === 0) {
        if (hasText) break;
        continue;
      }
      if (hasText || !uses.every(isHousekeeping)) return '';
      for (const use of uses) if (typeof use.id === 'string') toolUseIds.add(use.id);
      continue;
    }
    if (hasTranscriptRole(ev, 'user')) {
      if (!isPureToolResultUserEvent(ev.message?.content)) return '';
      for (const block of content) toolResultIds.push(block.tool_use_id);
      continue;
    }
    if (isClaudeStopHookContinuationEvent(ev) || isClaudeStopHookSummaryEvent(ev)) return '';
  }
  if (i < 0 || toolUseIds.size === 0) return '';
  if (!toolResultIds.every(id => typeof id === 'string' && toolUseIds.has(id))) return '';
  if (!events[i].uuid || !uuids.has(events[i].uuid!)) return '';
  return joinAssistantText(collectTrailingTextRun(events, i, uuids).run);
}

/**
 * True when a Claude Code tool_use only maintains the CLI's own auto-memory —
 * `<dataDir>/projects/<project>/memory/` of the data dir that owns
 * `transcriptPath` (`<dataDir>/projects/<project>/<session>.jsonl`). The
 * project slug is not compared: a worktree session keeps its memory under the
 * main repo's project dir.
 */
export function isClaudeMemoryToolUse(
  block: { name?: unknown; input?: unknown },
  transcriptPath: string | undefined,
): boolean {
  if (!transcriptPath) return false;
  const marker = '/projects/';
  const at = transcriptPath.lastIndexOf(marker);
  if (at === -1) return false;
  const projectsRoot = transcriptPath.slice(0, at + marker.length);
  const input = (block.input && typeof block.input === 'object' ? block.input : {}) as Record<string, unknown>;
  const home = homedir();
  const roots = [projectsRoot];
  if (home && projectsRoot.startsWith(`${home}/`)) roots.push(`~${projectsRoot.slice(home.length)}`);
  const escaped = roots.map(r => r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  if (block.name === 'Write' || block.name === 'Edit' || block.name === 'MultiEdit') {
    return typeof input.file_path === 'string'
      && new RegExp(`^(?:${escaped})[^/]+/memory/`).test(input.file_path);
  }
  if (block.name === 'Bash') {
    // e.g. `cd ~/.claude/projects/-repo/memory && printf … >> MEMORY.md`
    return typeof input.command === 'string'
      && new RegExp(`(?:${escaped})[^/\\s'"\`]+/memory(?![\\w.-])`).test(input.command);
  }
  return false;
}

/** XML wrappers Claude Code uses for synthetic user events that aren't real
 *  prompts (slash command invocation, local-command output caveat, etc.).
 *  These should usually carry `isMeta:true` and we'd filter on that — this
 *  list is a defense-in-depth check for jsonls where the flag is absent. */
const SYNTHETIC_USER_PREFIXES = [
  '<command-name>',
  '<command-message>',
  '<command-args>',
  '<local-command-caveat>',
  '<local-command-stdout>',
  '<local-command-stderr>',
  '<task-notification>',
];

const CLAUDE_USER_INTERRUPT_TEXT_RE = /^\[Request interrupted by user(?: for tool use)?\]$/;

/** True when a main-thread `role:'user'` record is Claude Code's synthetic
 *  user-interrupt marker (Esc / Ctrl-C): either stamped with
 *  `interruptedMessageId` or matching the exact standalone bracketed marker
 *  `[Request interrupted by user]` / `[Request interrupted by user for tool use]`.
 *  Human prose merely quoting that string will not match the anchored pattern. */
export function isClaudeUserInterruptEvent(ev: TranscriptEvent | null | undefined): boolean {
  if (!hasTranscriptRole(ev, 'user')) return false;
  if ((ev as any).isSidechain === true) return false;
  if (typeof ev!.interruptedMessageId === 'string' && ev!.interruptedMessageId.length > 0) return true;
  if ((ev as any).isMeta === true || (ev as any).isCompactSummary === true) return false;
  const content = ev!.message?.content;
  if (isPureToolResultUserEvent(content)) return false;
  const trimmed = stringifyUserContent(content).trim();
  if (CLAUDE_USER_INTERRUPT_TEXT_RE.test(trimmed)) return true;
  // Combined `[tool_result, text: "[Request interrupted by user for tool use]"]`:
  // Claude Code can pair a tool_result with the standalone interrupt notice in
  // one user record. Require at least one text block and EVERY non-tool_result
  // block to be a text block matching the exact anchored interrupt marker.
  if (Array.isArray(content) && content.length > 0) {
    let sawInterruptText = false;
    for (const block of content as any[]) {
      if (!block || typeof block !== 'object') return false;
      if (block.type === 'tool_result') continue;
      if (block.type !== 'text' || typeof block.text !== 'string') return false;
      if (!CLAUDE_USER_INTERRUPT_TEXT_RE.test(block.text.trim())) return false;
      sawInterruptText = true;
    }
    return sawInterruptText;
  }
  return false;
}

/** Exact standalone nudge Claude Code (>= 2.1.212) injects when an assistant
 *  turn ends with no user-visible text (thinking-only / empty content plus
 *  `stop_reason: "end_turn"`): the CLI appends this user record and immediately
 *  continues the same model turn so a visible response is produced. Some builds
 *  persist the record with `isMeta: true`; others write it as a plain user
 *  record, so the predicate deliberately does not gate on the flag.
 *
 *  Matching is anchored to the WHOLE trimmed text: a human message that quotes,
 *  translates, or discusses this sentence inside longer prose must never match. */
const CLAUDE_EMPTY_OUTPUT_CONTINUATION_TEXT_RE =
  /^\[Your previous response had no visible output\. Please continue and produce a user-visible response\.]$/;

export function isClaudeEmptyOutputContinuationEvent(ev: TranscriptEvent | null | undefined): boolean {
  if (!ev || typeof ev !== 'object' || isClaudeApiRequestBlob(ev)) return false;
  if (!hasTranscriptRole(ev, 'user') || (ev as any).isSidechain === true) return false;
  if ((ev as any).isCompactSummary === true) return false;
  const content = ev!.message?.content;
  if (isPureToolResultUserEvent(content)) return false;
  return CLAUDE_EMPTY_OUTPUT_CONTINUATION_TEXT_RE.test(stringifyUserContent(content).trim());
}

/** True when a user-role event carries a Claude synthetic/command prefix
 *  (`<command-name>`, `<local-command-*>`, `<task-notification>`, …). */
export function isSyntheticUserPrefixEvent(ev: TranscriptEvent | null | undefined): boolean {
  if (!hasTranscriptRole(ev, 'user')) return false;
  const text = normaliseForFingerprint(stringifyUserContent(ev!.message?.content));
  return text.length > 0 && SYNTHETIC_USER_PREFIXES.some(p => text.startsWith(p));
}

/** Tool-use block ids requested by a non-sidechain, non-API-error assistant record.
 *  Includes `<synthetic>` local tool calls (which keep the logical turn open). */
export function assistantToolUseIds(ev: TranscriptEvent | null | undefined): string[] {
  if (!hasTranscriptRole(ev, 'assistant') || (ev as any).isSidechain === true) return [];
  if (ev!.isApiErrorMessage === true) return [];
  const content = ev!.message?.content;
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const block of content as any[]) {
    if (block && block.type === 'tool_use' && typeof block.id === 'string' && block.id.length > 0) {
      ids.push(block.id);
    }
  }
  return ids;
}

/** Tool-result `tool_use_id` values returned in a non-sidechain `role:'user'` record. */
export function userToolResultIds(ev: TranscriptEvent | null | undefined): string[] {
  if (!hasTranscriptRole(ev, 'user') || (ev as any).isSidechain === true) return [];
  const content = ev!.message?.content;
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const block of content as any[]) {
    if (block && block.type === 'tool_result' && typeof block.tool_use_id === 'string' && block.tool_use_id.length > 0) {
      ids.push(block.tool_use_id);
    }
  }
  return ids;
}

/** True when a record is Claude Code's main-thread outgoing API request marker
 *  (`type:"api-request"`, `querySource:"repl_main_thread"`). Note: has no `uuid`. */
export function isMainThreadApiRequestEvent(ev: TranscriptEvent | null | undefined): boolean {
  return !!ev && typeof ev === 'object'
    && ev.type === 'api-request'
    && ev.querySource === MAIN_THREAD_QUERY_SOURCE;
}

const CLAUDE_STOP_HOOK_FEEDBACK_RE = /^(?:Stop|TaskCompleted|TeammateIdle) hook feedback:(?:\s|$)/;
const CLAUDE_STOP_HOOK_EVENTS = new Set(['Stop', 'TaskCompleted', 'TeammateIdle']);

function matchesStopHookEventName(value: unknown): boolean {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (CLAUDE_STOP_HOOK_EVENTS.has(value)) return true;
  const colonIdx = value.indexOf(':');
  return colonIdx > 0 && CLAUDE_STOP_HOOK_EVENTS.has(value.slice(0, colonIdx));
}

function isClaudeStopHookSummaryEvent(ev: TranscriptEvent | null | undefined): boolean {
  return !!ev && typeof ev === 'object' && ev.isSidechain !== true
    && ev.type === 'system' && ev.subtype === 'stop_hook_summary';
}

/** True when a main-thread `role:'user'` record is Claude Code's internal Stop-
 *  family hook feedback (`isMeta:true`, `"Stop hook feedback:\n..."` etc.)
 *  written when a Stop hook returns `{"decision":"block","reason":"..."}` or
 *  exits with blocking code 2. Requiring `isMeta === true` ensures human prompts
 *  that literally mention "Stop hook feedback:" are never swallowed. */
export function isClaudeStopHookFeedbackEvent(ev: TranscriptEvent | null | undefined): boolean {
  if (!ev || typeof ev !== 'object' || isClaudeApiRequestBlob(ev) || ev.isSidechain === true) return false;
  if (!hasTranscriptRole(ev, 'user') || ev.isMeta !== true || ev.isCompactSummary === true) return false;
  if (isPureToolResultUserEvent(ev.message?.content)) return false;
  const text = stringifyUserContent(ev.message?.content).trimStart();
  return CLAUDE_STOP_HOOK_FEEDBACK_RE.test(text);
}

/** True when a main-thread `type:'attachment'` record carries a Stop-family
 *  continuation trigger (`hook_blocking_error` for Stop/TaskCompleted/TeammateIdle,
 *  or non-empty `hook_additional_context` for Stop). */
export function isClaudeStopHookContinuationAttachment(ev: TranscriptEvent | null | undefined): boolean {
  if (!ev || typeof ev !== 'object' || ev.isSidechain === true || ev.type !== 'attachment') return false;
  const att = ev.attachment;
  if (!att || typeof att !== 'object') return false;
  if (att.type === 'hook_blocking_error') {
    return matchesStopHookEventName(att.hookEvent) || matchesStopHookEventName(att.hookName);
  }
  const isStopHook = att.hookEvent === 'Stop'
    || (att.hookEvent === undefined && (att.hookName === 'Stop' || (typeof att.hookName === 'string' && att.hookName.startsWith('Stop:'))));
  if (att.type === 'hook_additional_context' && isStopHook) {
    if (Array.isArray(att.content)) {
      return att.content.some(item => typeof item === 'string' && item.trim().length > 0);
    }
    return typeof att.content === 'string' && att.content.trim().length > 0;
  }
  return false;
}

/** True when a main-thread `type:'attachment'` record reports a non-blocking
 *  Stop-family hook failure (exit code != 0 and != 2, or execution error).
 *  These populate `stop_hook_summary.hookErrors` without continuing the turn. */
export function isClaudeStopHookNonBlockingErrorAttachment(ev: TranscriptEvent | null | undefined): boolean {
  if (!ev || typeof ev !== 'object' || ev.isSidechain === true || ev.type !== 'attachment') return false;
  const att = ev.attachment;
  if (!att || typeof att !== 'object') return false;
  if (att.type !== 'hook_non_blocking_error' && att.type !== 'hook_error_during_execution') return false;
  return matchesStopHookEventName(att.hookEvent) || matchesStopHookEventName(att.hookName);
}

/** True when a main-thread `system/stop_hook_summary` deterministically proves
 *  that a Stop hook forced same-turn model continuation (`preventedContinuation`
 *  is not true).
 *
 *  - Non-empty `hookAdditionalContext` always triggers continuation.
 *  - When `failedHookErrorIndexes` is present (Claude Code ≥2.1.332), any index
 *    in `hookErrors` outside `failedHookErrorIndexes` is a blocking hook error.
 *  - On older builds lacking `failedHookErrorIndexes`, `hookErrors` mixes
 *    non-blocking exit-1/127 stderr with blocking reasons, so this predicate
 *    stays fail-closed (blocking hooks on those builds already emit `Stop hook
 *    feedback:`, `hook_blocking_error`, and/or a main-thread `api-request`). */
export function isClaudeStopHookBlockingSummary(
  ev: TranscriptEvent | null | undefined,
): boolean {
  if (!isClaudeStopHookSummaryEvent(ev)) return false;
  if (ev!.preventedContinuation === true) return false;
  if (Array.isArray(ev!.hookAdditionalContext)
    && ev!.hookAdditionalContext.some(item => typeof item === 'string' && item.trim().length > 0)) {
    return true;
  }
  if (!Array.isArray(ev!.hookErrors) || ev!.hookErrors.length === 0) return false;
  if (!Array.isArray(ev!.failedHookErrorIndexes)) return false;
  const failed = new Set(ev!.failedHookErrorIndexes.filter((n): n is number => typeof n === 'number'));
  return ev!.hookErrors.some((item, idx) => !failed.has(idx) && typeof item === 'string' && item.trim().length > 0);
}

/** True when a main-thread record deterministically proves a Stop-family hook
 *  blocked turn completion and triggered same-turn continuation. */
export function isClaudeStopHookContinuationEvent(ev: TranscriptEvent | null | undefined): boolean {
  return isClaudeStopHookFeedbackEvent(ev)
    || isClaudeStopHookContinuationAttachment(ev)
    || isClaudeStopHookBlockingSummary(ev);
}

/** True when a main-thread Stop-family hook record explicitly halted
 *  continuation (`attachment(hook_stopped_continuation)` or
 *  `system/stop_hook_summary` with `preventedContinuation: true`). Overrides
 *  any earlier blocking hook in the same Stop-hook batch so the turn settles. */
export function isClaudeStopHookStoppedContinuationEvent(ev: TranscriptEvent | null | undefined): boolean {
  if (!ev || typeof ev !== 'object' || ev.isSidechain === true) return false;
  if (ev.type === 'attachment') {
    const att = ev.attachment;
    return !!att && typeof att === 'object'
      && att.type === 'hook_stopped_continuation'
      && (matchesStopHookEventName(att.hookEvent) || matchesStopHookEventName(att.hookName));
  }
  return isClaudeStopHookSummaryEvent(ev) && ev.preventedContinuation === true;
}

/** True when a non-sidechain `type:"attachment"` record is intra-turn machinery
 *  (e.g. inactivity reminders, `hook_additional_context`, `edited_text_file`,
 *  mid-turn absorbed `queued_command`, or absorbed `task-notification`) rather
 *  than a standalone new-turn `queued_command`. */
export function isIntraTurnAttachmentEvent(ev: TranscriptEvent | null | undefined): boolean {
  if (!ev || typeof ev !== 'object' || (ev as any).isSidechain === true) return false;
  if (ev.type !== 'attachment') return false;
  if (ev.attachment?.type === 'queued_command' && !isMidTurnAbsorbedQueuedCommand(ev) && isMeaningfulQueuedCommand(ev)) {
    return false;
  }
  return true;
}

/** True when a `type:'user'` (or `message.role:'user'`) event represents a
 *  *real* prompt the human typed — not Claude Code's internal machinery
 *  (tool_result, slash-command wrappers, isMeta/isCompactSummary markers,
 *  sidechain spawn events, user-interrupt markers). The bridge attribution queue
 *  and the adopt preamble extractor share this predicate to ensure they're seeing
 *  the same notion of "user input". */
export function isMeaningfulUserEvent(ev: TranscriptEvent | null | undefined): boolean {
  if (!hasTranscriptRole(ev, 'user')) return false;
  const flags = ev as any;
  if (flags.isMeta === true) return false;
  if (flags.isCompactSummary === true) return false;
  if (flags.isSidechain === true) return false;
  const content = ev!.message?.content;
  if (isPureToolResultUserEvent(content)) return false;
  if (isClaudeUserInterruptEvent(ev)) return false;
  // Claude Code's built-in empty-output auto-continuation nudge is intra-turn
  // machinery (exact standalone sentence, see
  // isClaudeEmptyOutputContinuationEvent), not a human prompt — including on
  // builds that persist it without `isMeta`.
  if (isClaudeEmptyOutputContinuationEvent(ev)) return false;
  const text = normaliseForFingerprint(stringifyUserContent(content));
  if (text.length === 0) return false;
  if (SYNTHETIC_USER_PREFIXES.some(p => text.startsWith(p))) return false;
  return true;
}

/** Claude Code's built-in CronCreate tool name. Its tool_result ack carries
 *  the session-scoped job id that later fire records report as
 *  `scheduledTaskId`. */
export const CLAUDE_CRON_CREATE_TOOL = 'CronCreate';

/** Assistant-event tool_use block ids that called the built-in CronCreate.
 *  The scheduled job id only comes back in the FOLLOWING user tool_result, so
 *  the caller pairs this with {@link cronCreateAcks} — same dispatch/ack split
 *  as background Task dispatches. */
export function cronCreateToolUseIds(ev: TranscriptEvent | null | undefined): string[] {
  if (!ev || isClaudeApiRequestBlob(ev) || (ev as any).isSidechain === true) return [];
  if (!hasTranscriptRole(ev, 'assistant')) return [];
  const content = ev.message?.content;
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const block of content as any[]) {
    if (block && block.type === 'tool_use' && typeof block.id === 'string'
      && block.name === CLAUDE_CRON_CREATE_TOOL) {
      ids.push(block.id);
    }
  }
  return ids;
}

/** Parse the CronCreate success ack. Real Claude Code (2.1.276 / 2.1.284,
 *  and a scan of 821 local session transcripts) uses DISTINCT nouns:
 *   - recurring: "Scheduled recurring job 02b077c4 (Every hour at :11) ..."
 *   - one-shot:  "Scheduled one-shot task bf15f538 (34 18 20 9 *) ..."
 *  An earlier regex only accepted `job`, so 13/16 real one-shot creates in
 *  the corpus never paired and their fires routed as unknown tasks. The
 *  `one-shot job` alternative stays for older builds that printed it. The
 *  caller gates acceptance on a pending CronCreate tool_use id, so a quoted
 *  ack inside unrelated output can never register a task; the tight shape
 *  here is defence in depth. */
const CRON_CREATE_ACK_TASK_ID_RE =
  /Scheduled\s+(?:recurring\s+job|one-shot\s+(?:job|task))\s+([0-9A-Za-z_-]{4,})\b/i;

export function cronCreateAcks(ev: TranscriptEvent | null | undefined):
  Array<{ toolUseId: string; taskId: string }> {
  if (!ev || isClaudeApiRequestBlob(ev) || (ev as any).isSidechain === true) return [];
  if (!hasTranscriptRole(ev, 'user')) return [];
  const content = ev.message?.content;
  if (!Array.isArray(content)) return [];
  const acks: Array<{ toolUseId: string; taskId: string }> = [];
  for (const block of content as any[]) {
    if (!block || block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
    const text = stringifyToolResultContent(block.content);
    const m = CRON_CREATE_ACK_TASK_ID_RE.exec(text);
    if (!m) continue;
    acks.push({ toolUseId: block.tool_use_id, taskId: m[1] });
  }
  return acks;
}

/** True when a `type:'user'` event is the fire record of a Claude Code
 *  **built-in** CronCreate scheduled turn. Two transcript shapes qualify:
 *
 *   - Claude Code ≥2.1.281: `isMeta:true` + `turnOrigin:"scheduled"`;
 *   - Claude Code ≤2.1.280: `isMeta:true` + `promptSource:"system"` with
 *     NO `turnOrigin`.
 *
 *  Both additionally require a non-empty `scheduledFireId`. These records are
 *  deliberately excluded from isMeaningfulUserEvent — they are scheduler
 *  machinery, not human typing — but they DO open a genuine model turn whose
 *  final answer the user expects in the originating Lark thread.
 *
 *  The guards are deliberately tight (validated against 820 real session
 *  transcripts): the isMeta check MUST precede the promptSource fallback —
 *  many non-scheduler records (incl. task_notification) carry
 *  `promptSource:"system"` with isMeta NOT true; and scheduledFireId is
 *  mandatory — cross-session-message records are isMeta:true +
 *  promptSource:"system" but have no fire id. A future build that drops
 *  scheduledFireId fails closed (silent bucket, never mis-delivered). A
 *  present turnOrigin other than "scheduled" (human/sdk/task_notification)
 *  is rejected outright. Distinct from botmux's own native scheduler
 *  (`botmux schedule add`), whose turns carry daemon-assigned
 *  `schedule:<taskId>:<uuid>` ids and never touch this path. */
export function isScheduledTurnStartEvent(ev: TranscriptEvent | null | undefined): boolean {
  if (!ev || typeof ev !== 'object' || isClaudeApiRequestBlob(ev) || !hasTranscriptRole(ev, 'user')) return false;
  // Hard guard: only internal meta records. Must stay ahead of the
  // promptSource fallback below.
  if (ev!.isMeta !== true) return false;
  if (ev!.turnOrigin !== undefined) {
    // Newer builds stamp the discriminator explicitly.
    if (ev!.turnOrigin !== 'scheduled') return false;
  } else {
    // Older builds (≤2.1.280) omit turnOrigin; recognise the fire via
    // promptSource. isMeta already passed; scheduledFireId still required.
    if (ev!.promptSource !== 'system') return false;
  }
  // Require the fire identity: every real CronCreate fire carries it, and it
  // rules out isMeta + promptSource:'system' lookalikes (cross-session
  // messages) that happen to lack it.
  if (typeof ev!.scheduledFireId !== 'string' || ev!.scheduledFireId.length === 0) return false;
  if (ev!.isSidechain === true || ev!.isCompactSummary === true) return false;
  return true;
}

/** True when a `type:'attachment'` line carries a queued-command payload
 *  representing a real submitted prompt. Claude writes one of these when it
 *  dequeues a type-ahead submission (right before the assistant's reply for
 *  that turn starts streaming) — the bridge attribution queue treats it
 *  exactly like a `role:user` event for turn-start purposes. Filters mirror
 *  isMeaningfulUserEvent's defenses (sidechain, empty / synthetic-prefix
 *  prompts) so a queued slash command can't false-start a Lark turn. */
export function isMeaningfulQueuedCommand(ev: TranscriptEvent | null | undefined): boolean {
  if (!isSubmittedQueuedCommand(ev)) return false;
  // Mid-turn absorbed message: intra-turn context, NOT a new conversation
  // turn boundary (see isMidTurnAbsorbedQueuedCommand).
  return !isMidTurnAbsorbedRendering(ev);
}

/** A submitted prompt that Claude Code (2.1+) folded into the turn already
 *  running instead of starting a new one: the user typed while a turn was in
 *  progress, and the attachment(queued_command) is rendered to the model as a
 *  system reminder (`renderedRole: "system"`, `<system-reminder>`). Not a turn
 *  boundary — but it is the moment that input entered the conversation, and it
 *  is the only transcript record it gets (no `role:user` line follows). */
export function isMidTurnAbsorbedQueuedCommand(ev: TranscriptEvent | null | undefined): boolean {
  return isSubmittedQueuedCommand(ev) && isMidTurnAbsorbedRendering(ev);
}

/** A queued-command payload after the shared safety filters, irrespective of
 *  who submitted it. Provenance-specific consumers layer their own policy on
 *  top instead of conflating turn admission with reply/activity boundaries. */
function isQueuedCommandRecord(ev: TranscriptEvent | null | undefined): ev is TranscriptEvent {
  if (!ev || typeof ev !== 'object') return false;
  if (ev.type !== 'attachment') return false;
  if (ev.attachment?.type !== 'queued_command') return false;
  if (ev.attachment.commandMode === 'task-notification') return false;
  if ((ev as any).isSidechain === true) return false;
  const text = normaliseForFingerprint(extractTurnStartText(ev));
  if (text.length === 0) return false;
  if (SYNTHETIC_USER_PREFIXES.some(p => text.startsWith(p))) return false;
  return true;
}

/** Peer input is real main-thread model work, but not a human prompt boundary. */
function isPeerQueuedCommand(ev: TranscriptEvent | null | undefined): boolean {
  return isQueuedCommandRecord(ev) && ev.attachment?.origin?.kind === 'peer';
}

function isSubmittedQueuedCommand(ev: TranscriptEvent | null | undefined): ev is TranscriptEvent {
  if (!isQueuedCommandRecord(ev)) return false;
  // Peer reports use commandMode:'prompt' too, but must not end the current
  // human turn or reset its background-agent prompt sequence. Inspect the
  // structured origin rather than isMeta or text: real human submissions can
  // also carry isMeta, or contain a literal <agent-message> example.
  return ev.attachment?.origin?.kind !== 'peer';
}

/** Any folded queued command ends the preceding folded input's reply run.
 *  This deliberately includes peer reports: their answers belong to that peer
 *  input, not to an earlier human fold, but peer still must not become an
 *  absorbed Lark turn via isMidTurnAbsorbedQueuedCommand. */
function isFoldedQueuedCommandBoundary(ev: TranscriptEvent | null | undefined): boolean {
  return isQueuedCommandRecord(ev) && isMidTurnAbsorbedRendering(ev);
}

function isMidTurnAbsorbedRendering(ev: TranscriptEvent): boolean {
  if ((ev as any).renderedRole === 'system') return true;
  const rendered = (ev as any).rendered;
  return Array.isArray(rendered)
    && rendered.some((r: any) => typeof r?.content === 'string' && r.content.includes('<system-reminder>'));
}

export interface AdoptPreamble {
  /** The most recent meaningful user prompt's text (post-stringify, no
   *  whitespace collapse — preserves the prompt's actual formatting). */
  userText: string;
  /** All assistant visible-text emitted between that user prompt and the
   *  end of the events list, joined with blank lines. tool_use blocks are
   *  excluded; sidechain assistant events are excluded. */
  assistantText: string;
}

/** Walk the events forward and return every *completed* user/assistant
 *  exchange. "Completed" here means: a meaningful user prompt followed by
 *  at least one assistant event with visible text. tool_use / tool_result
 *  events do NOT reset the turn — they're intra-turn machinery, so a
 *  prompt → tool_use → tool_result → assistant text sequence still counts
 *  as a single turn. An unfinished final user prompt is omitted. */
function collectAssistantTurns(
  events: TranscriptEvent[],
): { turns: AdoptPreamble[]; lastMeaningfulTurnCompleted: boolean } {
  const turns: AdoptPreamble[] = [];
  let userText: string | null = null;
  let assistantTexts: string[] = [];
  const flush = () => {
    if (userText === null || assistantTexts.length === 0) return;
    turns.push({ userText, assistantText: assistantTexts.join('\n\n') });
  };

  for (const ev of events) {
    if (!ev || typeof ev !== 'object' || isClaudeApiRequestBlob(ev)) continue;
    if (isMeaningfulUserEvent(ev)) {
      // New turn boundary — reset the assistant accumulator.
      flush();
      userText = stringifyUserContent(ev.message?.content);
      assistantTexts = [];
      continue;
    }
    if (!hasTranscriptRole(ev, 'assistant')) continue;
    if ((ev as any).isSidechain === true) continue;
    const text = extractAssistantText(ev);
    if (text.length === 0) continue;
    if (userText !== null) assistantTexts.push(text);
  }

  flush();
  return { turns, lastMeaningfulTurnCompleted: userText !== null && assistantTexts.length > 0 };
}

export function extractAssistantTurns(events: TranscriptEvent[]): AdoptPreamble[] {
  return collectAssistantTurns(events).turns;
}

export function extractLastAssistantTurn(events: TranscriptEvent[]): AdoptPreamble | null {
  const collected = collectAssistantTurns(events);
  return collected.lastMeaningfulTurnCompleted ? collected.turns.at(-1) ?? null : null;
}

/**
 * True when a user-role event carries ONLY tool_result blocks — Claude
 * Code's representation of "tool returned this output" between an
 * assistant tool_use and the assistant's continuation. Both the bridge
 * attribution queue and the on-disk fingerprint search must skip these:
 *
 *   - the queue would treat tool output as fresh local input and disable
 *     collection mid-turn,
 *   - the fingerprint search would false-positive on log content that
 *     happens to contain the Lark fingerprint substring (e.g. a short
 *     "hello" message hijacked by an unrelated jsonl whose tool_result
 *     dumped a log line containing "hello"). Re-exported by
 *     bridge-turn-queue.ts so both consumers share the same predicate
 *     and never drift apart.
 */
export function isPureToolResultUserEvent(content: unknown): boolean {
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.every((block: any) => block?.type === 'tool_result');
}

/**
 * Stringify a transcript user event's content to a flat string. Handles
 * both legacy bare-string content and the array-of-blocks form.
 *
 * Lives here (not in bridge-turn-queue.ts) so the in-process attribution
 * state machine and the on-disk fingerprint search use *exactly* the
 * same text — otherwise multi-line / array-content Lark messages stop
 * matching one path or the other and bridges silently break.
 */
export function stringifyUserContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content as any[]) {
    if (typeof block?.text === 'string') parts.push(block.text);
    else if (typeof block?.content === 'string') parts.push(block.content);
  }
  return parts.join('\n');
}

/**
 * Collapse whitespace + trim. This is the stable identity normalisation used
 * when a Lark mark or a persisted fingerprint/hash is created. Keep literal
 * backslashes significant: removing them here would make distinct inputs
 * collide and would make pre-upgrade journal entries impossible to migrate
 * (their line breaks have already been collapsed to spaces).
 */
/**
 * Invisible control/joiner/BiDi characters stripped by `sanitizeClaudeInput`
 * before writing prompts to Claude Code's PTY. Shared by prompt fingerprinting,
 * hook composer-prefix safety checks, and submit-failure composer matching so
 * every side normalises the exact same character class.
 */
export const CLAUDE_STRIPPED_INVISIBLE_RE = /[\u200B-\u200D\u2060-\u2064\uFEFF\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

export function normaliseForFingerprint(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/**
 * Normalisation candidates for input read back from a CLI transcript.
 * The first two candidates preserve the original raw-text contract: legacy
 * identity, then at most one backslash dropped before each LF/CRLF. Consumers
 * such as Cursor rely on those exact positions for soft-newline attribution.
 *
 * Claude's real pasted_content transport shell adds unwrapped legacy/residue
 * variants only after those raw candidates. Residue variants are comparison-only:
 * never use them to create a mark, a persisted hash, or consumption evidence.
 * Exact-consumption roles are exposed separately by the candidate-set view below,
 * rather than inferred from an appended candidate's array position. A genuine
 * line-ending backslash remains significant in the raw first candidate throughout.
 */
export function normaliseTranscriptFingerprintCandidateSet(s: string): {
  candidates: string[];
  /** Complete values that may prove exact consumption (never residue variants). */
  exactCandidates: string[];
} {
  const legacy = normaliseForFingerprint(s);
  const withoutSoftNewlineResidue = normaliseForFingerprint(s.replace(/\\(?=\r?\n)/g, ''));
  const candidates = withoutSoftNewlineResidue === legacy ? [legacy] : [legacy, withoutSoftNewlineResidue];
  const exactCandidates = [legacy];
  const unwrapped = unwrapClaudePastedContent(s);
  if (unwrapped !== s) {
    const unwrappedLegacy = normaliseForFingerprint(unwrapped);
    const unwrappedWithoutResidue = normaliseForFingerprint(unwrapped.replace(/\\(?=\r?\n)/g, ''));
    for (const candidate of [unwrappedLegacy, unwrappedWithoutResidue]) {
      if (!candidates.includes(candidate)) candidates.push(candidate);
    }
    if (!exactCandidates.includes(unwrappedLegacy)) exactCandidates.push(unwrappedLegacy);
  }
  return { candidates, exactCandidates };
}

export function normaliseTranscriptFingerprintCandidates(s: string): string[] {
  return normaliseTranscriptFingerprintCandidateSet(s).candidates;
}

/**
 * Find the most recently-modified `.jsonl` file in a Claude Code project
 * directory.
 *
 * `acceptCandidate` lets callers narrow the candidate set — the bridge's
 * quiet-mtime fallback passes a trust-set predicate so a sibling Claude
 * pane writing in the same project dir cannot hijack the watcher.
 * Without it any actively-written sibling jsonl wins the mtime race and
 * the bridge enters a flap loop with the pid resolver pulling it back.
 *
 * Returns null when the directory doesn't exist, has no jsonl files, or
 * every candidate was rejected by `acceptCandidate`.
 */
export function findLatestJsonl(
  dir: string,
  opts?: { acceptCandidate?: (path: string) => boolean },
): string | null {
  if (!existsSync(dir)) return null;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  const accept = opts?.acceptCandidate;
  let latestPath: string | null = null;
  let latestMtime = -Infinity;
  for (const name of entries) {
    if (!name.endsWith('.jsonl')) continue;
    const full = join(dir, name);
    if (accept && !accept(full)) continue;
    try {
      const st = statSync(full);
      if (!st.isFile()) continue;
      if (st.mtimeMs > latestMtime) {
        latestMtime = st.mtimeMs;
        latestPath = full;
      }
    } catch {
      // File disappeared between readdir and stat — ignore.
    }
  }
  return latestPath;
}

/**
 * Search every `.jsonl` file in `dir` for one whose contents include the
 * given fingerprint. Used by the bridge watcher to detect a session
 * switch (`/clear` / `/resume`) caused by the user's pane: when a Lark
 * message is pending and its content fingerprint shows up in a NEW jsonl
 * file, that file is the user's current session and we should switch.
 *
 * Pinning the switch decision to fingerprint match (rather than mtime)
 * avoids hijacking by sibling Claude Code panes in the same project
 * directory — they'll write busy jsonls but won't ever contain our Lark
 * fingerprint.
 *
 * Optional `excludePath` skips the file we're already watching so the
 * caller's "did it change?" comparison is cheap.
 *
 * Reads only the trailing 1 MB of each candidate (fingerprints land near
 * the end of the jsonl when Claude has just written them) — long-lived
 * sessions can grow to tens of MB so a full read would be wasteful.
 * Callers should still gate on "an unstarted pending turn exists" rather
 * than calling this on every poll tick.
 */
export interface JsonlFingerprintSearchOptions {
  /** Skip the file the caller is already watching/checking. */
  excludePath?: string;
  /** Ignore older files when the caller is looking for a just-written submit. */
  minMtimeMs?: number;
  /** Drop events whose `timestamp` field is older than this (millis since
   *  epoch). Defends against short fingerprints ("hello", "test") matching
   *  old user lines in unrelated sibling jsonls — file mtime alone isn't
   *  enough since a sibling Claude pane could be actively writing. Events
   *  with no parseable timestamp are dropped as well (see
   *  {@link eventAtOrAfter}). */
  minEventTimestampMs?: number;
  /** Also match Claude Code type-ahead enqueue events, whose content is not role:user. */
  includeQueueOperations?: boolean;
  /** Called on each normalized transcript candidate. When supplied, this
   *  replaces the legacy substring predicate so callers can require stronger
   *  exact-payload proof without changing other fingerprint consumers. */
  candidateMatcher?: (candidate: string) => boolean;
  /** Called on each candidate that already passed the fingerprint match.
   *  Returning `false` skips the candidate and continues searching older
   *  files in the directory (mtime-descending walk). Used by the bridge
   *  watcher to reject sibling-pane jsonls whose sessionId we don't trust,
   *  without losing the chance to find a legitimate /clear rotation buried
   *  under a busier sibling. Default (no callback): accept the first
   *  fingerprint match like the original behaviour. */
  acceptCandidate?: (path: string) => boolean;
  /** Also scan Task/Agent subagent transcripts at
   *  `<projectDir>/<sessionId>/subagents/*.jsonl`. While the TUI is viewing a
   *  subagent, Claude Code hands a submitted prompt to THAT agent and records
   *  it only in its jsonl — the session jsonl the bridge is watching gets no
   *  record of it, so the top-level-only scan reports a false
   *  submit_unconfirmed although the prompt landed. Subagent candidates only
   *  accept the records Claude writes for a human message forwarded to the
   *  agent (see jsonlTailMatchFingerprint). Only `<uuid>/subagents/` is
   *  descended (one level), matching Claude Code's on-disk layout, so
   *  unrelated nested directories are not walked. Callers that PIN the matched
   *  path as the new bridge target must leave this off: a subagent jsonl must
   *  never replace the session jsonl as the watched transcript. */
  includeSubagentTranscripts?: boolean;
  /** After the primary bucket misses, search sibling buckets under the same
   *  Claude `projects/` root. Used only for fingerprint recovery: the same
   *  session id can survive as a frozen copy in one bucket while Claude writes
   *  the pending turn in another. Ignored outside that directory layout. */
  searchAcrossProjects?: boolean;
  /** Also match `attachment(queued_command)` records (text in
   *  `attachment.prompt`), except task notifications. A prompt handed to a
   *  RUNNING subagent is only ever written this way, once the agent takes its
   *  next step. Independent of includeSubagentTranscripts, which only widens
   *  the file set: this widens what counts as a submit record in every
   *  scanned file, so callers that pin the matched path or treat a match as
   *  session-switch evidence must leave it off. */
  includeQueuedCommandAttachments?: boolean;
}

/** True when the event carries a parseable timestamp at or after `floorMs`.
 *  An event without one cannot be placed after the floor: Claude Code writes
 *  `api-request-blob` records (a copy of a request's user content, no
 *  timestamp) next to the original prompt, so letting them through matched a
 *  new Lark turn against an hours-old identical prompt in another session's
 *  file. */
function eventAtOrAfter(ev: { timestamp?: unknown }, floorMs: number): boolean {
  if (typeof ev.timestamp !== 'string') return false;
  const evMs = Date.parse(ev.timestamp);
  return Number.isFinite(evMs) && evMs >= floorMs;
}

/** Scan a single jsonl file's tail for a Lark message fingerprint. Same
 *  parsing rules as `findJsonlContainingFingerprint` (decode role:user content,
 *  optionally also queue-operation/enqueue, normalise whitespace, then
 *  substring-match the fingerprint). Used by the claude-code adapter when
 *  the pid resolver has just switched to a rotated jsonl that may already
 *  contain the just-submitted user event. */
export function jsonlContainsFingerprint(
  path: string,
  fingerprint: string,
  opts?: {
    includeQueueOperations?: boolean;
    minEventTimestampMs?: number;
    candidateMatcher?: (candidate: string) => boolean;
  },
): boolean {
  if (fingerprint.length === 0 || !existsSync(path)) return false;
  let size: number;
  try { size = statSync(path).size; } catch { return false; }
  if (size === 0) return false;
  const includeQueueOps = opts?.includeQueueOperations ?? false;
  const minEventTimestampMs = opts?.minEventTimestampMs;
  const len = Math.min(size, 1024 * 1024);
  let buf: Buffer;
  try {
    const fd = openSync(path, 'r');
    try {
      buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
  const text = buf.toString('utf8');
  const lines = text.split('\n');
  // Skip the leading partial line when we read a strict tail (size > len).
  const startIdx = size > len ? 1 : 0;
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let ev: any;
    try { ev = JSON.parse(line); } catch { continue; }
    if (!ev || typeof ev !== 'object') continue;
    // Per-event timestamp guard: short fingerprints would otherwise
    // false-match old user events in unrelated sibling jsonls (file
    // mtime can be recent if a sibling Claude pane is actively writing
    // its own turns). We compare against `event.timestamp` rather than
    // file mtime to be precise.
    if (minEventTimestampMs !== undefined && !eventAtOrAfter(ev, minEventTimestampMs)) continue;
    const role = ev.message?.role ?? ev.type;
    let lineText = '';
    if (role === 'user') {
      // Skip pure tool_result events — Claude Code records them as
      // role:user but they're internal turn machinery, not the user's
      // actual prompt. A tool_result that dumps log output containing
      // the fingerprint substring would otherwise hijack the search.
      if (isPureToolResultUserEvent(ev.message?.content)) continue;
      lineText = stringifyUserContent(ev.message?.content);
    } else if (
      includeQueueOps &&
      ev.type === 'queue-operation' &&
      ev.operation === 'enqueue'
    ) {
      lineText = typeof ev.content === 'string' ? ev.content : stringifyUserContent(ev.content);
    } else {
      continue;
    }
    const candidates = normaliseTranscriptFingerprintCandidates(lineText);
    if (opts?.candidateMatcher
      ? candidates.some(opts.candidateMatcher)
      : candidates.some(candidate => candidate.length > 0 && candidate.includes(fingerprint))) return true;
  }
  return false;
}

/** A Claude Code session directory is named by the session uuid; subagent
 *  transcripts live directly under `<uuid>/subagents/`. Matching this shape
 *  (instead of descending every subdirectory) keeps the fingerprint fan-out
 *  bounded when a project dir accumulates unrelated nested folders. */
const SESSION_SUBDIR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Tail-scan one jsonl file for the fingerprint. Mirrors the event-decoding
 *  rules used everywhere else: role:user text (pure tool_result events
 *  skipped), optionally queue-operation enqueue and queued_command
 *  attachments, whitespace-normalised substring match, with a per-event
 *  timestamp guard. Returns:
 *  - 'match' when a fingerprint-bearing event was found,
 *  - 'veto' when a match was found but acceptCandidate rejected the file,
 *  - 'none' otherwise. */
function jsonlTailMatchFingerprint(
  path: string,
  fingerprint: string,
  opts: JsonlFingerprintSearchOptions,
  requireForwardedSubagentMessage = false,
): 'match' | 'veto' | 'none' {
  let hit = false;
  try {
    const fd = openSync(path, 'r');
    try {
      const size = statSync(path).size;
      // Read at most the trailing 1MB — fingerprints land near the end
      // of the jsonl when Claude just wrote them. Cheaper than reading
      // an entire long-lived session.
      const len = Math.min(size, 1024 * 1024);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      const text = buf.toString('utf8');
      // We must NOT do a raw includes() here: Claude writes user content
      // as a JSON-encoded string, so any newline in the Lark message is
      // serialized as `\n` on disk while our fingerprint has it
      // collapsed to a single space. Parse each complete jsonl line,
      // pick role:user events, and apply the same stringify+normalise
      // we use in BridgeTurnQueue.ingest. Skip the leading partial line
      // when we read a strict tail (size > len), since it likely begins
      // mid-line.
      const lines = text.split('\n');
      const startIdx = size > len ? 1 : 0;
      for (let i = startIdx; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        let ev: any;
        try { ev = JSON.parse(line); } catch { continue; }
        if (!ev || typeof ev !== 'object') continue;
        // Per-event timestamp guard — see jsonlContainsFingerprint for
        // the full rationale. Required to keep short fingerprints
        // ("hello", "test") from matching old user lines in unrelated
        // sibling jsonls.
        if (opts.minEventTimestampMs !== undefined && !eventAtOrAfter(ev, opts.minEventTimestampMs)) continue;
        const role = ev.message?.role ?? ev.type;
        let text = '';
        if (role === 'user') {
          // A subagent transcript opens with its task instruction and also
          // gets meta user records that no human sent (system reminders, task
          // notifications, messages from the parent agent), any of which may
          // quote the same text. Only a human message forwarded to the agent
          // proves this submission landed: Claude writes it (when the message
          // resumes a stopped agent) with isMeta and origin.kind 'human'.
          if (requireForwardedSubagentMessage && !(ev.isMeta === true && ev.origin?.kind === 'human')) continue;
          // Skip pure tool_result events — see jsonlContainsFingerprint
          // for the full rationale; in short, tool_result content is
          // log output, not user input, and would false-match short
          // fingerprints like "hello" in unrelated jsonls.
          if (isPureToolResultUserEvent(ev.message?.content)) continue;
          text = stringifyUserContent(ev.message?.content);
        } else if (
          opts.includeQueueOperations &&
          // Subagent candidates accept only the forwarded-human shapes.
          !requireForwardedSubagentMessage &&
          ev.type === 'queue-operation' &&
          ev.operation === 'enqueue'
        ) {
          text = typeof ev.content === 'string' ? ev.content : stringifyUserContent(ev.content);
        } else if (
          opts.includeQueuedCommandAttachments &&
          ev.type === 'attachment' &&
          ev.attachment?.type === 'queued_command' &&
          ev.attachment.commandMode !== 'task-notification'
        ) {
          // A running subagent also receives queued_command records from its
          // parent agent (origin 'coordinator') and task notifications.
          if (requireForwardedSubagentMessage && ev.attachment.origin?.kind !== 'human') continue;
          const prompt = ev.attachment.prompt;
          text = typeof prompt === 'string' ? prompt : stringifyUserContent(prompt);
        } else {
          continue;
        }
        const candidates = normaliseTranscriptFingerprintCandidates(text);
        if (opts.candidateMatcher
          ? candidates.some(opts.candidateMatcher)
          : candidates.some(candidate => candidate.length > 0 && candidate.includes(fingerprint))) {
          hit = true;
          break;
        }
      }
    } finally {
      closeSync(fd);
    }
  } catch { /* unreadable — treat as no match */ }
  if (!hit) return 'none';
  return opts.acceptCandidate && !opts.acceptCandidate(path) ? 'veto' : 'match';
}

function claudeSiblingProjectDirs(dir: string): string[] {
  const projectsRoot = dirname(dir);
  // Test fixtures and non-Claude callers sometimes pass an arbitrary directory.
  // Never fan that out into its unrelated parent (for example, all of /tmp).
  if (basename(projectsRoot) !== 'projects') return [];
  let entries: string[];
  try { entries = readdirSync(projectsRoot); } catch { return []; }
  return entries.sort()
    .map(name => join(projectsRoot, name))
    .filter(path => path !== dir);
}

function pathsByTranscriptActivity(paths: readonly string[]): Array<ClaudeTranscriptActivity & { path: string }> {
  const withActivity: Array<ClaudeTranscriptActivity & { path: string }> = [];
  for (const path of paths) {
    try {
      const stat = statSync(path);
      if (stat.isFile()) withActivity.push({ path, mtimeMs: stat.mtimeMs, size: stat.size });
    } catch { /* the candidate disappeared after the content match */ }
  }
  return withActivity.sort((a, b) => compareClaudeTranscriptActivity(b, a) || a.path.localeCompare(b.path));
}

/** One content match per project bucket, newest/most active first. The bridge
 *  needs the complete set to reject ambiguous same-sid copies; boolean submit
 *  confirmation can instead use the single-path helper below. */
export function findJsonlsContainingFingerprintAcrossProjects(
  dir: string,
  fingerprint: string,
  options: JsonlFingerprintSearchOptions = {},
): string[] {
  if (fingerprint.length === 0) return [];
  const matches: string[] = [];
  for (const projectDir of [dir, ...claudeSiblingProjectDirs(dir)]) {
    const matched = findJsonlContainingFingerprint(projectDir, fingerprint, {
      ...options,
      searchAcrossProjects: false,
    });
    if (matched) matches.push(matched);
  }
  return pathsByTranscriptActivity(matches).map(candidate => candidate.path);
}

function uniqueMostActiveJsonl(paths: readonly string[]): string | null {
  const candidates = pathsByTranscriptActivity(paths);
  if (candidates.length === 0) return null;
  // A boolean submit probe cannot express path ambiguity. Fail closed instead
  // of pinning the lexicographically first equal-activity duplicate.
  if (candidates.length > 1
    && compareClaudeTranscriptActivity(candidates[0]!, candidates[1]!) === 0) return null;
  return candidates[0]!.path;
}

export function findJsonlContainingFingerprint(
  dir: string,
  fingerprint: string,
  excludePathOrOptions?: string | JsonlFingerprintSearchOptions,
): string | null {
  if (!existsSync(dir) || fingerprint.length === 0) return null;
  const opts: JsonlFingerprintSearchOptions =
    typeof excludePathOrOptions === 'string'
      ? { excludePath: excludePathOrOptions }
      : (excludePathOrOptions ?? {});
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  // Walk newest-first so a recently-rotated jsonl is found before older
  // ones; if two files contain the fingerprint (rare, e.g. user pasted
  // the same message into two panes) we prefer the more recent.
  const candidates: Array<{ path: string; mtime: number; subagent: boolean }> = [];
  const addCandidateFile = (full: string, mtimeMs: number, subagent = false): void => {
    if (opts.excludePath && full === opts.excludePath) return;
    if (opts.minMtimeMs !== undefined && mtimeMs < opts.minMtimeMs) return;
    candidates.push({ path: full, mtime: mtimeMs, subagent });
  };
  for (const name of entries) {
    const full = join(dir, name);
    try {
      const st = statSync(full);
      if (st.isFile()) {
        if (name.endsWith('.jsonl')) addCandidateFile(full, st.mtimeMs);
        continue;
      }
      // Subagent transcripts: <projectDir>/<session-uuid>/subagents/*.jsonl.
      // A prompt submitted while the TUI views a subagent lands in the
      // SUBAGENT's jsonl, not the session jsonl. Only this exact shape is
      // descended (one level) — see SESSION_SUBDIR_RE.
      if (!st.isDirectory() || !opts.includeSubagentTranscripts) continue;
      if (!SESSION_SUBDIR_RE.test(name)) continue;
      const subDir = join(full, 'subagents');
      let subEntries: string[];
      try {
        subEntries = readdirSync(subDir);
      } catch {
        continue;
      }
      for (const subName of subEntries) {
        if (!subName.endsWith('.jsonl')) continue;
        const subFull = join(subDir, subName);
        try {
          const subSt = statSync(subFull);
          if (subSt.isFile()) addCandidateFile(subFull, subSt.mtimeMs, true);
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  for (const { path, subagent } of candidates) {
    // A veto moves on to the next-older candidate instead of returning null
    // after the first fingerprint hit (sibling-pane hijack guard).
    if (jsonlTailMatchFingerprint(path, fingerprint, opts, subagent) === 'match') return path;
  }
  if (opts.searchAcrossProjects) {
    const matches: string[] = [];
    for (const sibling of claudeSiblingProjectDirs(dir)) {
      const matched = findJsonlContainingFingerprint(sibling, fingerprint, {
        ...opts,
        searchAcrossProjects: false,
      });
      if (matched) matches.push(matched);
    }
    return uniqueMostActiveJsonl(matches);
  }
  return null;
}

/**
 * Stronger sibling-pane recovery anchor than the substring fingerprint
 * search. Walks every `.jsonl` in `dir` and returns the paths whose
 * trailing 1MB contains a user/queue event whose normalised text is
 * EXACTLY equal to `normalisedContent` (not a substring), respecting
 * `excludePath`, `minMtimeMs`, `minEventTimestampMs`,
 * `includeQueueOperations`, and `acceptCandidate` the same way as
 * `findJsonlContainingFingerprint`.
 *
 * Returns *all* matches in mtime-descending order — callers must
 * abstain when the result has length > 1, since multiple files containing
 * the same exact normalised content cannot be disambiguated without
 * stronger evidence (and forcing a switch would risk picking the wrong
 * pane). The caller's typical pattern is:
 *
 *   - 1 match → switch to it (legitimate post-/clear recovery)
 *   - 0 matches → no recovery this tick; wait for stronger signal
 *   - >1 match → log and abstain; surface a diagnostic to the user
 *
 * Used by the bridge fingerprint fallback's recovery path for in-pane
 * `/clear`: substring matches risk hijacking on short fingerprints (the
 * literal text "test" matches "run tests" / "test bridge"), but full
 * equality on a Lark message we just wrote is a much stronger anchor.
 */
export function findJsonlsContainingExactContent(
  dir: string,
  normalisedContent: string,
  options?: JsonlFingerprintSearchOptions,
): string[] {
  if (!existsSync(dir) || normalisedContent.length === 0) return [];
  const opts: JsonlFingerprintSearchOptions = options ?? {};
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const candidates: Array<{ path: string; mtime: number }> = [];
  for (const name of entries) {
    if (!name.endsWith('.jsonl')) continue;
    const full = join(dir, name);
    if (opts.excludePath && full === opts.excludePath) continue;
    try {
      const st = statSync(full);
      if (!st.isFile()) continue;
      if (opts.minMtimeMs !== undefined && st.mtimeMs < opts.minMtimeMs) continue;
      candidates.push({ path: full, mtime: st.mtimeMs });
    } catch { /* ignore */ }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  const matches: string[] = [];
  for (const { path } of candidates) {
    if (opts.acceptCandidate && !opts.acceptCandidate(path)) continue;
    try {
      const fd = openSync(path, 'r');
      try {
        const size = statSync(path).size;
        const len = Math.min(size, 1024 * 1024);
        const buf = Buffer.alloc(len);
        readSync(fd, buf, 0, len, size - len);
        const text = buf.toString('utf8');
        const lines = text.split('\n');
        const startIdx = size > len ? 1 : 0;
        let hit = false;
        for (let i = startIdx; i < lines.length; i++) {
          const line = lines[i].trim();
          if (!line) continue;
          let ev: any;
          try { ev = JSON.parse(line); } catch { continue; }
          if (!ev || typeof ev !== 'object') continue;
          if (opts.minEventTimestampMs !== undefined && !eventAtOrAfter(ev, opts.minEventTimestampMs)) continue;
          const role = ev.message?.role ?? ev.type;
          let raw = '';
          if (role === 'user') {
            if (isPureToolResultUserEvent(ev.message?.content)) continue;
            raw = stringifyUserContent(ev.message?.content);
          } else if (
            opts.includeQueueOperations &&
            ev.type === 'queue-operation' &&
            ev.operation === 'enqueue'
          ) {
            raw = typeof ev.content === 'string' ? ev.content : stringifyUserContent(ev.content);
          } else {
            continue;
          }
          if (normaliseTranscriptFingerprintCandidates(raw).includes(normalisedContent)) {
            hit = true;
            break;
          }
        }
        if (hit) matches.push(path);
      } finally {
        closeSync(fd);
      }
    } catch { /* unreadable — skip */ }
  }
  return matches;
}

/**
 * Partition transcript events into history (timestamp ≤ cutoff) and live
 * (timestamp > cutoff, or no parseable timestamp). Used by the bridge
 * watcher when it switches to a new jsonl that may contain pre-existing
 * conversation: anything older than the cutoff (e.g. iTerm-typed turns
 * the user produced before the Lark mark fired) belongs in the seen-set
 * via `BridgeTurnQueue.absorb` so the worker doesn't replay them as
 * "🖥️ 终端本地对话" cards. Anything newer is fed through `ingest()` so
 * the freshly-written Lark user event can match its pending fingerprint.
 *
 * Events with malformed / missing timestamps fall into `live`: better
 * to forward an unattributable event once than to silently drop a real
 * reply because Claude omitted a timestamp.
 */
export function splitTranscriptEventsByCutoff(
  events: TranscriptEvent[],
  cutoffMs: number,
): { history: TranscriptEvent[]; live: TranscriptEvent[] } {
  const history: TranscriptEvent[] = [];
  const live: TranscriptEvent[] = [];
  for (const ev of events) {
    let evMs = Number.NaN;
    if (typeof ev.timestamp === 'string') evMs = Date.parse(ev.timestamp);
    if (Number.isFinite(evMs) && evMs <= cutoffMs) history.push(ev);
    else live.push(ev);
  }
  return { history, live };
}
