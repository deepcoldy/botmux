/**
 * Reader for Grok Build's per-session ACP update stream.
 *
 * Path: `$GROK_HOME/sessions/<url-encoded-cwd>/<sessionId>/updates.jsonl`
 *
 * Grok 2.x unified instead uses agent-host/sessions/<id>/session.sqlite;
 * drainGrokTranscript dispatches that layout to grok-unified-transcript.ts.
 * Everything below the dispatcher remains the legacy ACP reader.
 *
 * Bridge contract (same as Codex/CoCo/Pi): emit only
 *   - `user`            — real user prompt (`user_message_chunk`)
 *   - `assistant_final` — the LAST contiguous run of `agent_message_chunk`s
 *                         closed by `turn_completed` (possibly empty)
 *
 * "Last contiguous run": grok streams progress narration between tool calls
 * as agent_message_chunks too (most real turns carry 2–5 such groups). Codex
 * parity is `phase=final_answer` only — the visible final reply — so any
 * agent-message group followed by a tool call, thought, or tool hook is
 * **dropped immediately** (buffer cleared, offset advanced). Only a group that
 * reaches `turn_completed` without an intervening tool call / thought is
 * emitted as visible text. Turn lifecycle hooks (such as `stop` or `stop_failure`)
 * and passive background events (such as background tasks or memory dreams) do
 * NOT indicate tool narration and must never discard buffered reply text.
 * A `session_end` hook discards unfinished text and releases the cursor.
 * The terminal event itself is emitted even when that text is empty: durable
 * delivery completion is keyed to Grok's authoritative `turn_completed`, never
 * to whether the model produced a user-visible closing paragraph. This also
 * keeps the 1s poller from rewinding across long tool stretches (hundreds of
 * tool_call_update lines).
 *
 * Public narration and tools can additionally emit cosmetic `cot` events
 * when includePublicActivity is enabled. Thoughts and hook payloads stay local.
 * These events never close a turn, so the queue never closes a
 * Lark turn on narration. Type-ahead follow-ups park until the active turn
 * finishes (Grok queue semantics ≈ CoCo), so the transcript stays interleaved
 * user1 → assistant_final1 → user2 → assistant_final2 — CodexBridgeQueue's
 * HOL-block-drop still applies if a steer-like merge ever appears.
 */
import {
  existsSync, statSync, openSync, readSync, closeSync, readdirSync, readFileSync,
  realpathSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { BackgroundTaskSignals, CodexBridgeEvent, CodexDrainResult } from './codex-transcript.js';
import { boundSubjectForTransport, subjectFromInputObject } from './cot-subject.js';
import { beginJsonlDrain, iterateJsonlLines } from './jsonl-cursor.js';
import {
  encodeGrokCwd, grokSessionsRoot, grokUpdatesPath, grokSummaryPath,
  resolveGrokCwdBucketDir, grokUnifiedSessionsRoot, grokUnifiedSqlitePath,
  grokUnifiedSessionLeasesRoot, grokAgentHostRoot, grokSameWorkspace,
} from './grok-paths.js';
import {
  drainGrokUnifiedTranscript,
  grokUnifiedSessionIdFromPath,
  inspectGrokUnifiedSession,
  isGrokUnifiedTranscriptPath,
  locateGrokUnifiedTranscript,
} from './grok-unified-transcript.js';
import { grokTerminalOutcome } from './grok-turn-terminal.js';
import { readSafeBoundedFileSync } from './safe-transcript-open.js';
import { isBotmuxInjectedPrompt } from './resumable-session-discovery.js';
import { listProcessOpenFiles } from '../utils/process-open-files.js';
import { stripBotmuxDisplayBlocks } from '../utils/prompt-display-strip.js';
import type { ResumableSession } from '../adapters/cli/types.js';

const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GROK_SESSIONS_ANCHOR = '/.grok/sessions/';
const TITLE_MAX = 80;

export type GrokBridgeEvent = CodexBridgeEvent;
export type GrokDrainResult = Omit<CodexDrainResult, 'state'> & { state?: unknown };

function truncateTitle(text: string): string {
  const norm = text.replace(/\s+/g, ' ').trim();
  if (!norm) return '';
  return norm.length > TITLE_MAX ? `${norm.slice(0, TITLE_MAX - 1)}…` : norm;
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!content || typeof content !== 'object') return '';
  const c = content as { type?: string; text?: string };
  if (typeof c.text === 'string') return c.text;
  return '';
}

function legacyTranscriptCandidate(sessionId: string, cwd?: string): string | undefined {
  if (cwd) {
    const preferred = grokUpdatesPath(sessionId, cwd);
    if (existsSync(preferred)) return preferred;
  }
  const root = grokSessionsRoot();
  if (!existsSync(root)) return undefined;
  let entries: string[];
  try { entries = readdirSync(root); } catch { return undefined; }
  for (const name of entries) {
    if (name.endsWith('.sqlite') || name.endsWith('.lock')) continue;
    const candidate = join(root, name, sessionId, 'updates.jsonl');
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** Resolve either native layout while retaining the historical function name
 *  for callers that still refer to the bridge source as "updates". */
export function findGrokTranscriptBySessionId(sessionId: string, cwd?: string): string | undefined {
  if (!sessionId || !SESSION_UUID_RE.test(sessionId)) return undefined;
  const legacy = legacyTranscriptCandidate(sessionId, cwd);
  const unified = locateGrokUnifiedTranscript(sessionId, cwd);
  if (!legacy) return unified?.path;
  if (!unified) return legacy;
  let legacyFreshness = 0;
  let legacyEmpty = false;
  try {
    const stat = statSync(legacy);
    legacyFreshness = stat.mtimeMs;
    legacyEmpty = stat.size === 0;
  } catch {
    return unified.path;
  }
  if (unified.empty && !legacyEmpty) return legacy;
  if (legacyEmpty && !unified.empty) return unified.path;
  // Agent-host rewrites whole files, so their mtimes are not trustworthy.
  // updatedAtMs + the non-empty root above are the unified freshness evidence.
  return unified.freshnessMs >= legacyFreshness ? unified.path : legacy;
}

/** Locate updates.jsonl or unified session.sqlite for a session id. */
export function findGrokUpdatesBySessionId(sessionId: string, cwd?: string): string | undefined {
  return findGrokTranscriptBySessionId(sessionId, cwd);
}

export function findGrokSummaryBySessionId(sessionId: string, cwd?: string): string | undefined {
  if (!sessionId || !SESSION_UUID_RE.test(sessionId)) return undefined;
  if (cwd) {
    const p = grokSummaryPath(sessionId, cwd);
    if (existsSync(p)) return p;
  }
  const root = grokSessionsRoot();
  if (!existsSync(root)) return undefined;
  let entries: string[];
  try { entries = readdirSync(root); } catch { return undefined; }
  for (const name of entries) {
    if (name.endsWith('.sqlite') || name.endsWith('.lock')) continue;
    const p = join(root, name, sessionId, 'summary.json');
    if (existsSync(p)) return p;
  }
  return undefined;
}

/** True when either a legacy summary.json or a legal unified meta+SQLite pair
 *  exists (resume preflight). Empty unified roots are still real sessions. */
export function grokSessionExists(sessionId: string, cwd?: string): boolean | undefined {
  if (!sessionId) return false;
  try {
    if (SESSION_UUID_RE.test(sessionId) && locateGrokUnifiedTranscript(sessionId, cwd)) return true;
    // Legacy lookup still prefers cwd then scans every bucket.
    return !!findGrokSummaryBySessionId(sessionId, cwd);
  } catch {
    return undefined;
  }
}

/** True when the session DIRECTORY exists in any cwd bucket — regardless of
 *  summary.json. Grok creates the dir (with summary.json) at TUI startup and
 *  REFUSES `--session-id <id>` when the dir already exists ("Session ID is
 *  already in use", exit 1) — so a fresh spawn must probe the dir itself, not
 *  the resume preflight's summary.json. */
export function grokSessionDirExists(sessionId: string, cwd?: string): boolean {
  if (!sessionId || !SESSION_UUID_RE.test(sessionId)) return false;
  try {
    if (locateGrokUnifiedTranscript(sessionId)) return true;
    if (cwd && existsSync(join(resolveGrokCwdBucketDir(cwd), sessionId))) return true;
    const root = grokSessionsRoot();
    if (!existsSync(root)) return false;
    for (const name of readdirSync(root)) {
      if (name.endsWith('.sqlite') || name.endsWith('.lock')) continue;
      if (existsSync(join(root, name, sessionId))) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export interface GrokSessionPathHit {
  sessionId: string;
  /** Historical public field name; unified stores session.sqlite here. */
  updatesPath: string;
}

function pathRestUnderRoots(target: string, roots: readonly string[]): { base: string; rest: string } | undefined {
  for (const root of roots) {
    if (target.startsWith(`${root}/`)) return { base: root, rest: target.slice(root.length + 1) };
  }
  return undefined;
}

function physicalPathVariants(path: string): string[] {
  try {
    const real = realpathSync(path);
    return real === path ? [path] : [path, real];
  } catch {
    return [path];
  }
}

function matchUnifiedGrokSessionPath(target: string): GrokSessionPathHit | undefined {
  const sqliteTarget = target.replace(/-(?:wal|shm)$/, '');
  const sessionId = grokUnifiedSessionIdFromPath(sqliteTarget);
  if (!sessionId) return undefined;
  const root = grokUnifiedSessionsRoot();
  let matched = pathRestUnderRoots(sqliteTarget, physicalPathVariants(root));
  if (!matched) {
    const anchor = '/.grok/agent-host/sessions/';
    const index = sqliteTarget.indexOf(anchor);
    if (index >= 0) {
      matched = {
        base: sqliteTarget.slice(0, index + anchor.length - 1),
        rest: sqliteTarget.slice(index + anchor.length),
      };
    }
  }
  if (!matched || matched.rest !== `${sessionId}/session.sqlite`) return undefined;
  return { sessionId, updatesPath: sqliteTarget };
}

function matchGrokSessionPath(target: string): GrokSessionPathHit | undefined {
  const unified = matchUnifiedGrokSessionPath(target);
  if (unified) return unified;
  // Try the CONFIGURED sessions root first so a custom GROK_HOME is honored,
  // then fall back to the default `/.grok/sessions/` anchor. Physical variants
  // cover procfs/lsof resolving a symlinked HOME before reporting an fd.
  const root = grokSessionsRoot();
  let matched = pathRestUnderRoots(target, physicalPathVariants(root));
  if (!matched) {
    const idx = target.indexOf(GROK_SESSIONS_ANCHOR);
    if (idx >= 0) {
      matched = {
        base: target.slice(0, idx + GROK_SESSIONS_ANCHOR.length - 1),
        rest: target.slice(idx + GROK_SESSIONS_ANCHOR.length),
      };
    }
  }
  if (!matched) return undefined;
  // …/sessions/<encoded-cwd>/<sessionId>/…
  const parts = matched.rest.split('/').filter(Boolean);
  if (parts.length < 2) return undefined;
  const sessionId = parts[1];
  if (!sessionId || !SESSION_UUID_RE.test(sessionId)) return undefined;
  // Prefer the session dir + updates.jsonl even if the open fd is another file.
  // Return the configured logical root when it names the same live stream; the
  // physical procfs spelling is only discovery evidence, not a public path change.
  const logicalPath = join(root, parts[0]!, sessionId, 'updates.jsonl');
  const updatesPath = matched.base !== root && existsSync(logicalPath)
    ? logicalPath
    : join(matched.base, parts[0]!, sessionId, 'updates.jsonl');
  return { sessionId, updatesPath };
}

/** Extract the grok session id from any path under the sessions root — used
 *  by the worker to detect a `/new` / `/clear` / `/resume` rotation (new
 *  session id at the same pid) and re-attach the bridge. */
export function grokSessionIdFromPath(path: string): string | undefined {
  return matchGrokSessionPath(path)?.sessionId;
}

type GrokPidHit = {
  hit: GrokSessionPathHit;
  via: 'client' | 'fd' | 'daemon';
  freshnessMs: number;
};

function normalizedGrokPidHit(
  hit: GrokSessionPathHit,
  via: GrokPidHit['via'],
  cwd?: string,
): GrokPidHit | undefined {
  if (isGrokUnifiedTranscriptPath(hit.updatesPath)) {
    const unified = locateGrokUnifiedTranscript(hit.sessionId, cwd);
    if (!unified) return undefined;
    // A shared agent-host may hold child-agent stores beside the TUI's own.
    // A lease client match is already strong, but still reject a native child.
    const inspection = inspectGrokUnifiedSession(unified.path);
    if (!inspection || inspection.isSubagent) return undefined;
    return { hit: { sessionId: hit.sessionId, updatesPath: unified.path }, via, freshnessMs: unified.freshnessMs };
  }
  if (cwd) {
    try {
      const summary = JSON.parse(readFileSync(join(dirname(hit.updatesPath), 'summary.json'), 'utf8'));
      const summaryCwd = summary?.info?.cwd;
      if (typeof summaryCwd === 'string' && summaryCwd && !grokSameWorkspace(summaryCwd, cwd)) return undefined;
    } catch { /* the fd itself remains legacy ownership evidence */ }
  }
  let freshnessMs = 0;
  try { freshnessMs = statSync(hit.updatesPath).mtimeMs; } catch {
    try { freshnessMs = statSync(dirname(hit.updatesPath)).mtimeMs; } catch { return undefined; }
  }
  return { hit, via, freshnessMs };
}

function grokLeasePidHits(pid: number, cwd?: string): GrokPidHit[] {
  const root = grokUnifiedSessionLeasesRoot();
  const hits: GrokPidHit[] = [];
  let entries: string[];
  try { entries = readdirSync(root); } catch { return hits; }
  for (const name of entries) {
    if (!name.endsWith('.lock')) continue;
    const sessionId = name.slice(0, -5);
    if (!SESSION_UUID_RE.test(sessionId)) continue;
    try {
      const read = readSafeBoundedFileSync(join(root, name), 4096, grokAgentHostRoot());
      if (!read) continue;
      const lines = read.content.toString('utf8').split(/\r?\n/).map(line => line.trim());
      const daemonPid = Number(lines[0]);
      const clientPid = Number(lines[2]);
      const via = clientPid === pid ? 'client' : daemonPid === pid ? 'daemon' : undefined;
      if (!via) continue;
      const hit = normalizedGrokPidHit({ sessionId, updatesPath: grokUnifiedSqlitePath(sessionId) }, via, cwd);
      if (hit) hits.push(hit);
    } catch { /* partial / replaced lease: retry on the next probe */ }
  }
  return hits;
}

function grokDescendantPids(pid: number): number[] {
  if (process.platform !== 'linux') return [];
  const result: number[] = [];
  let frontier = [pid];
  for (let depth = 0; depth < 4 && frontier.length > 0 && result.length < 64; depth++) {
    const next: number[] = [];
    for (const parent of frontier) {
      let text: string;
      try { text = readFileSync(`/proc/${parent}/task/${parent}/children`, 'utf8'); } catch { continue; }
      for (const token of text.trim().split(/\s+/)) {
        const child = Number(token);
        if (!Number.isSafeInteger(child) || child <= 0 || child === pid || result.includes(child)) continue;
        result.push(child);
        next.push(child);
        if (result.length >= 64) break;
      }
    }
    frontier = next;
  }
  return result;
}

/** Bind a live Grok pid to its session via the exact lease client, TUI/agent-host
 *  descendant open fds, or (only when workspace filtering leaves one session)
 *  the shared daemon's lease. Legacy fd rotation keeps newest-stream behavior. */
export function findGrokSessionByPid(
  pid: number,
  cwd?: string,
): GrokSessionPathHit | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const hits: GrokPidHit[] = [...grokLeasePidHits(pid, cwd)];
  const seen = new Set(hits.map(hit => `${hit.hit.sessionId.toLowerCase()}:${hit.via}`));
  const addFdHits = (targetPid: number) => {
    const targets = listProcessOpenFiles(targetPid, { skipDeleted: true });
    if (!targets) return;
    for (const target of targets) {
      const matched = matchGrokSessionPath(target);
      if (!matched) continue;
      const normalized = normalizedGrokPidHit(matched, 'fd', cwd);
      if (!normalized) continue;
      const key = `${normalized.hit.sessionId.toLowerCase()}:fd`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push(normalized);
    }
  };
  addFdHits(pid);
  for (const child of grokDescendantPids(pid)) addFdHits(child);

  const clientHits = hits.filter(hit => hit.via === 'client');
  const fdHits = hits.filter(hit => hit.via === 'fd');
  const daemonHits = hits.filter(hit => hit.via === 'daemon');
  if (daemonHits.length > 1 && clientHits.length === 0 && fdHits.length === 0) return undefined;
  const candidates = clientHits.length > 0 ? clientHits : fdHits.length > 0 ? fdHits : daemonHits;
  let best: GrokPidHit | undefined;
  for (const hit of candidates) {
    if (!best || hit.freshnessMs > best.freshnessMs
      || (hit.freshnessMs === best.freshnessMs
        && isGrokUnifiedTranscriptPath(hit.hit.updatesPath)
        && !isGrokUnifiedTranscriptPath(best.hit.updatesPath))) best = hit;
  }
  return best?.hit;
}

function parseTimestampMs(obj: any, update: any): number {
  const meta = update?._meta ?? obj?.params?._meta ?? obj?._meta;
  if (meta && typeof meta.agentTimestampMs === 'number') return meta.agentTimestampMs;
  if (typeof obj?.timestamp === 'number') {
    // Grok uses seconds-ish unix in some builds and ms in others; treat
    // small values as seconds.
    return obj.timestamp < 1e12 ? obj.timestamp * 1000 : obj.timestamp;
  }
  return Date.now();
}

function eventUuid(path: string, lineStart: number, update: any, obj: any): string {
  const meta = update?._meta ?? obj?.params?._meta ?? obj?._meta;
  if (meta && typeof meta.eventId === 'string' && meta.eventId) return meta.eventId;
  return `${path}:${lineStart}`;
}

/** Read `cancelTrigger` from the first `_meta` that actually carries it.
 *  Production `turn_completed` lines put it on `params._meta`; fixtures may
 *  hang it on `update._meta`. Do not stop at an inner `_meta` that only has
 *  eventId / timestamps. */
function grokCancelTrigger(update: any, obj: any): string {
  for (const meta of [update?._meta, obj?.params?._meta, obj?._meta]) {
    if (!meta || typeof meta !== 'object') continue;
    const trigger = (meta as { cancelTrigger?: unknown }).cancelTrigger;
    if (typeof trigger === 'string' && trigger.trim()) return trigger.trim().toLowerCase();
  }
  return '';
}

function activityPreview(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

/**
 * Test whether an ACP session update represents a tool execution, reasoning step,
 * or session termination that interrupts an open agent reply group.
 *
 * Design rationale:
 * We use an explicit whitelist of interruption events (tools, thoughts, plans,
 * tool hooks, and session_end) rather than dropping on any unknown non-message event.
 * This ensures turn-level lifecycle hooks (such as 'stop' / 'stop_failure' which run
 * when generation finishes right before turn_completed) and passive background events
 * (such as background_tasks, memory dreams, compaction) do NOT discard buffered reply text.
 * Meanwhile, session_end explicitly drops any unfinished partial agent group so an
 * aborted session does not pin newOffset or leak stale text into subsequent turns.
 */
export function isGrokNarrationInterruption(update: any): boolean {
  const su = update?.sessionUpdate as string | undefined;
  if (!su) return false;
  if (su === 'tool_call' || su === 'tool_call_update' || su === 'agent_thought_chunk' || su === 'plan') {
    return true;
  }
  if (su === 'hook_execution') {
    const ev = typeof update.event_name === 'string' ? update.event_name.trim().toLowerCase() : '';
    return ev === 'pre_tool_use' || ev === 'post_tool_use' || ev === 'post_tool_use_failure' || ev === 'session_end';
  }
  return false;
}

/**
 * Increment-read updates.jsonl. Agent chunks of the CURRENT contiguous group
 * are buffered. A tool call, thought, or tool hook while a group is buffered
 * **drops that group immediately** and advances the offset (narration cannot
 * become the final answer — codex final_answer parity). The next agent chunk
 * starts a fresh group; `turn_completed` always emits a terminal
 * `assistant_final` event, with whatever group is still buffered as its
 * (possibly empty) text. If the file ends mid-group, newOffset rewinds to the
 * group's first chunk so the next poll re-reads it (queue dedups by uuid).
 * includePublicActivity preserves consumed narration and tool events in a
 * separate cosmetic channel without changing final selection.
 */
export function drainGrokUpdates(
  path: string, fromOffset: number, options: { includePublicActivity?: boolean } = {},
): GrokDrainResult {
  const step = beginJsonlDrain(path, fromOffset);
  if (step.kind !== 'read') return { events: [], newOffset: step.newOffset, pendingTail: '' };
  const start = step.start;
  const { completeText, pendingTail } = step.window;

  // Pure partial-line window (writer mid-flush, no '\n' yet): never advance.
  // ''.split('\n') yields [''] — treating that as a bare newline would push
  // offset by 1 and desync the next poll so the finished line fails JSON.parse
  // and is silently dropped (codex drainCodexRollout keeps newOffset = start).
  if (!completeText) {
    return { events: [], newOffset: start, pendingTail };
  }

  const events: GrokBridgeEvent[] = [];
  let agentParts: string[] = [];
  let openTurnStartOffset: number | null = null;
  let openTurnSessionId: string | undefined;
  let backgroundTasks: BackgroundTaskSignals | undefined;

  for (const { line, lineStart } of iterateJsonlLines(completeText, start)) {
    let obj: any;
    try { obj = JSON.parse(line); } catch { continue; }
    const update = obj?.params?.update ?? obj?.update;
    if (!update || typeof update !== 'object') continue;
    const su = update.sessionUpdate as string | undefined;
    const sessionId =
      (typeof obj?.params?.sessionId === 'string' && obj.params.sessionId)
      || (typeof update.sessionId === 'string' && update.sessionId)
      || undefined;
    const timestampMs = parseTimestampMs(obj, update);
    const uuid = eventUuid(path, lineStart, update, obj);

    if (su === 'user_message_chunk') {
      // Drop any unfinished agent buffer — a new user turn supersedes it.
      agentParts = [];
      openTurnStartOffset = null;
      openTurnSessionId = undefined;
      const textContent = contentText(update.content).trim();
      if (textContent) {
        events.push({
          uuid,
          timestampMs,
          kind: 'user',
          text: textContent,
          sourceSessionId: sessionId,
        });
      }
      continue;
    }

    // Background tasks (bash / monitor). Grok writes the launch, a full
    // `background_tasks` list on every change, and `task_completed` when one
    // stops; a task can outlive the turn and wake the agent later. Passive for
    // the reply: these never touch the buffered agent group.
    if (su === 'task_backgrounded' || su === 'background_tasks' || su === 'task_completed') {
      const bg = (backgroundTasks ??= { launched: [], settled: [] });
      if (su === 'task_backgrounded' && typeof update.task_id === 'string' && update.task_id) {
        bg.launched.push({ taskId: update.task_id, kind: update.monitor_description ? 'monitor' : 'shell', atMs: timestampMs });
      } else if (su === 'background_tasks' && Array.isArray(update.tasks)) {
        for (const task of update.tasks) {
          if (typeof task?.task_id !== 'string' || !task.task_id) continue;
          if (task.status === 'running') {
            bg.launched.push({ taskId: task.task_id, kind: task.kind === 'monitor' ? 'monitor' : 'shell', atMs: timestampMs });
          } else {
            bg.settled.push(task.task_id);
          }
        }
      } else if (su === 'task_completed' && typeof update.task_snapshot?.task_id === 'string' && update.task_snapshot.task_id) {
        bg.settled.push(update.task_snapshot.task_id);
      }
      continue;
    }

    if (su === 'agent_message_chunk') {
      const chunk = contentText(update.content);
      if (chunk) {
        if (openTurnStartOffset === null) openTurnStartOffset = lineStart;
        if (sessionId) openTurnSessionId = sessionId;
        agentParts.push(chunk);
      }
      // The offset must not move past an open group — handled at the end.
      continue;
    }

    if (su === 'turn_completed') {
      // Visible fallback text comes only from a still-buffered (post-tool)
      // group. Narration groups were already dropped on the tool_call/thought
      // that followed them. The terminal boundary itself is NOT conditional on
      // text: an empty/error/cancelled turn must still release (or fail) an
      // exact durable delivery attempt.
      const cancelTrigger = grokCancelTrigger(update, obj);
      const outcome = grokTerminalOutcome(
        update.stop_reason ?? update.stopReason,
        cancelTrigger,
      );
      // send_now abort: drop buffered partial so worker cannot post it as a
      // normal final_output while the newer prompt is already in flight.
      const dropSupersededText = outcome.terminalStatus === 'ambiguous'
        && outcome.terminalErrorCode === 'grok_turn_cancelled';
      const finalText = dropSupersededText ? '' : agentParts.join('').trim();
      agentParts = [];
      openTurnStartOffset = null;
      events.push({
        uuid,
        timestampMs,
        kind: 'assistant_final',
        text: finalText,
        sourceSessionId: sessionId ?? openTurnSessionId,
        ...outcome,
      });
      openTurnSessionId = undefined;
      continue;
    }

    // Only an interrupted group is public narration; stop hooks and passive
    // events leave it buffered for the final reply or subsequent chunks.
    // Use the group's first byte offset so re-reading an incomplete tail
    // preserves the bridge queue's event deduplication identity.
    if (options.includePublicActivity && isGrokNarrationInterruption(update) && agentParts.length > 0) {
      events.push({
        uuid: `${path}:${openTurnStartOffset}:narration`, timestampMs,
        kind: 'cot', text: '', sourceSessionId: openTurnSessionId ?? sessionId,
        cotEntries: [{ kind: 'text', text: agentParts.join('') }],
      });
    }
    if (options.includePublicActivity && typeof update.toolCallId === 'string' && update.toolCallId) {
      const id = update.toolCallId;
      if (su === 'tool_call') {
        const input = update.rawInput;
        const args = input === undefined ? '' : typeof input === 'string' ? input : JSON.stringify(input);
        const subject = boundSubjectForTransport(subjectFromInputObject(input)
          || (typeof input?.target_file === 'string' ? input.target_file : ''));
        events.push({
          uuid, timestampMs, kind: 'cot', text: '', sourceSessionId: sessionId,
          cotEntries: [{ kind: 'tool_call', id,
            name: typeof update.title === 'string' ? update.title : 'tool', args: activityPreview(args, 600),
            ...(subject ? { subject } : {}),
          }],
        });
      } else if (su === 'tool_call_update' && ['completed', 'failed'].includes(update.status)) {
        const content = Array.isArray(update.content) ? update.content
          .filter((item: any) => item?.type === 'content' && item.content?.type === 'text')
          .map((item: any) => contentText(item.content)).join('\n') : '';
        const output = update.rawOutput;
        const result = content || (output === undefined ? '' : typeof output === 'string' ? output : JSON.stringify(output));
        events.push({
          uuid, timestampMs, kind: 'cot', text: '', sourceSessionId: sessionId,
          // Match the existing Codex/Pi preview budget before IPC/storage.
          // The shared accumulator checks its cap before appending an entry.
          cotEntries: [{ kind: 'tool_result', id, result: activityPreview(result, 800) }],
        });
      }
    }
    // Do not publish agent_thought_chunk or hook payloads. Only public
    // assistant narration and tool activity enter the reply card.
    // tool_call / thought / tool hooks — any buffered agent group is
    // mid-turn narration before a tool and can never be the final answer.
    // Drop it and advance past this line so the 1s poller does not rewind
    // through hundreds of tool_call_update events every tick.
    // Turn lifecycle hooks (such as 'stop' / 'stop_failure') and passive background
    // events must NOT drop buffered agent text.
    if (isGrokNarrationInterruption(update)) {
      if (agentParts.length > 0) {
        agentParts = [];
        openTurnStartOffset = null;
        openTurnSessionId = undefined;
      }
    }
  }

  // Mid-group at EOF (final reply still streaming): rewind so agent chunks
  // are re-read next tick.
  const newOffset = openTurnStartOffset !== null
    ? openTurnStartOffset
    : step.window.newOffset;

  return { events, newOffset, pendingTail, ...(backgroundTasks ? { backgroundTasks } : {}) };
}

export function drainGrokTranscript(
  path: string,
  fromOffset: number,
  options: { includePublicActivity?: boolean; adoptMode?: boolean; state?: unknown } = {},
): GrokDrainResult {
  return isGrokUnifiedTranscriptPath(path)
    ? drainGrokUnifiedTranscript(path, fromOffset, options)
    : drainGrokUpdates(path, fromOffset, options);
}

/** Current file size helper for submit-verify baseByte. */
export function grokFileSize(path: string): number {
  if (!existsSync(path)) return 0;
  try { return statSync(path).size; } catch { return 0; }
}

function normaliseNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** The text Grok's composer submits for pasted `text` (measured identical on
 *  1.0.5 / 1.0.13 / 1.0.67 / 1.0.70): every tab becomes four spaces and every
 *  `\r` becomes `\n`, so a CRLF turns into a blank line. prompt_history stores
 *  this trimmed; the `prompt.enqueue` log line counts its UTF-8 bytes untrimmed. */
export function grokComposerText(text: string): string {
  return text.replace(/\t/g, '    ').replace(/\r/g, '\n');
}

/**
 * Scan the bucket-level prompt_history.jsonl from `fromByte` for a submit
 * whose `prompt` equals `expectedText` (modulo newline normalisation — the
 * composer stores multi-line input verbatim with `\n`). prompt_history is
 * written at submit time for an IDLE composer ("even while a turn is
 * running" was verified on 0.2.93 but no longer holds on 1.0.5: a mid-turn
 * submit parks in grok's queue and appends only at DEQUEUE, the instant the
 * previous turn completes — so busy-turn verifies miss until then; see
 * {@link matchGrokPromptEnqueue} for that receipt). Returns the owning session
 * id when found.
 *
 * Concurrent safety: the file is cwd-bucket shared. Two workers in the same
 * repo can append identical prompt text under different session_ids. Callers
 * MUST pass `preferSessionId` (from {@link findGrokSessionByPid} of their
 * CLI pid) so we never claim another worker's line. Without a prefer id we
 * only accept a match when all matching lines agree on a single session_id
 * (or have no id); ambiguous multi-sid hits fail closed.
 */
export function matchGrokPromptAppend(
  path: string,
  fromByte: number,
  expectedText: string,
  opts?: { preferSessionId?: string },
): { found: boolean; cliSessionId?: string } {
  if (!expectedText || !existsSync(path)) return { found: false };
  let size: number;
  try { size = statSync(path).size; } catch { return { found: false }; }
  const start = size < fromByte ? 0 : fromByte;
  if (size <= start) return { found: false };
  const len = size - start;
  const buf = Buffer.alloc(len);
  try {
    const fd = openSync(path, 'r');
    try { readSync(fd, buf, 0, len, start); } finally { closeSync(fd); }
  } catch { return { found: false }; }
  const expected = normaliseNewlines(expectedText);
  const expectedTrimmed = expected.trim();
  const expectedComposer = grokComposerText(expectedText).trim();
  const matches: Array<{ cliSessionId?: string }> = [];
  for (const line of buf.toString('utf8').split('\n')) {
    if (!line) continue;
    let obj: any;
    try { obj = JSON.parse(line); } catch { continue; } // partial tail — later poll re-reads
    if (typeof obj?.prompt !== 'string') continue;
    const got = normaliseNewlines(obj.prompt);
    // Exact match modulo newline normalisation; trim fallback tolerates the
    // composer stripping leading/trailing whitespace on submit; the composer
    // form covers a body with tabs or CRLF, which Grok rewrites before storing.
    if (obj.prompt === expectedText || got === expected || got.trim() === expectedTrimmed
      || obj.prompt.trim() === expectedComposer) {
      const sid = typeof obj.session_id === 'string' && SESSION_UUID_RE.test(obj.session_id)
        ? obj.session_id
        : undefined;
      matches.push({ cliSessionId: sid });
    }
  }
  if (matches.length === 0) return { found: false };

  const prefer = opts?.preferSessionId?.trim();
  if (prefer) {
    const hit = matches.find((m) => m.cliSessionId === prefer);
    if (hit) return { found: true, cliSessionId: hit.cliSessionId };
    // Preferred sid not among matches yet (slow append / other worker's lines
    // only) — keep polling; never fall through to another sid.
    return { found: false };
  }

  // No process binding: only safe when every match agrees on the same sid
  // (or none). Multiple distinct sids ⇒ concurrent workers — fail closed.
  const sids = new Set(
    matches.map((m) => m.cliSessionId).filter((s): s is string => !!s),
  );
  if (sids.size > 1) return { found: false };
  if (sids.size === 1) {
    const only = [...sids][0]!;
    return { found: true, cliSessionId: only };
  }
  // Matched text but no session_id fields — confirm submit without rotation.
  return { found: true };
}

/** Grok trims its unified log by rewriting it. Once the file is shorter than
 *  a write's baseline only its tail can hold that write's line. */
const UNIFIED_LOG_SHRUNK_TAIL_BYTES = 1024 * 1024;

/**
 * Scan Grok's unified log from `fromByte` for the composer accepting this
 * submit: a `prompt.enqueue` line from `pid` whose `ctx.len` is the UTF-8 byte
 * length of {@link grokComposerText}(`expectedText`) and whose `ts` is not
 * before `sinceMs`.
 *
 * Grok writes that line when Enter lands, idle or mid-turn (measured 1.0.5 –
 * 1.0.70), whereas prompt_history and updates.jsonl record a queued follow-up
 * only at dequeue. It is therefore the receipt for a busy-turn submit.
 *
 * The file is shared by every Grok process under GROK_HOME, so only an exact
 * `pid` counts. A PID-namespaced sandbox logs its inner pid, which can collide
 * across sandboxes: it never matches and the caller keeps relying on
 * prompt_history. `sinceMs` rejects an earlier same-length submit whose line
 * was flushed late.
 */
export function matchGrokPromptEnqueue(
  path: string,
  fromByte: number,
  expectedText: string,
  opts: { pid: number; sinceMs: number },
): boolean {
  if (!expectedText || !existsSync(path)) return false;
  let size: number;
  try { size = statSync(path).size; } catch { return false; }
  const start = size < fromByte ? Math.max(0, size - UNIFIED_LOG_SHRUNK_TAIL_BYTES) : fromByte;
  if (size <= start) return false;
  const buf = Buffer.alloc(size - start);
  try {
    const fd = openSync(path, 'r');
    try { readSync(fd, buf, 0, buf.length, start); } finally { closeSync(fd); }
  } catch { return false; }
  const expectedBytes = Buffer.byteLength(grokComposerText(expectedText), 'utf8');
  for (const line of buf.toString('utf8').split('\n')) {
    if (!line.includes('"prompt.enqueue"')) continue;
    let obj: any;
    try { obj = JSON.parse(line); } catch { continue; } // partial tail — later poll re-reads
    if (obj?.msg !== 'prompt.enqueue' || obj.pid !== opts.pid) continue;
    if (obj.ctx?.len !== expectedBytes) continue;
    const atMs = typeof obj.ts === 'string' ? Date.parse(obj.ts) : NaN;
    if (Number.isFinite(atMs) && atMs >= opts.sinceMs) return true;
  }
  return false;
}

function looksLikeBotmuxPrompt(text: string): boolean {
  return isBotmuxInjectedPrompt(text);
}

/** Head-read cap for /adopt discovery: real updates.jsonl files run to
 *  megabytes, and the first user prompt (title + botmux-filter input) sits
 *  within the first few KB after the startup hook events — never read the
 *  whole file per session just to list candidates. */
const DISCOVER_HEAD_BYTES = 256 * 1024;

/** First real user prompt from the head of updates.jsonl (bounded read). */
function readFirstUserChunk(path: string): string | undefined {
  try {
    const size = statSync(path).size;
    const len = Math.min(size, DISCOVER_HEAD_BYTES);
    if (len <= 0) return undefined;
    const buf = Buffer.alloc(len);
    const fd = openSync(path, 'r');
    try { readSync(fd, buf, 0, len, 0); } finally { closeSync(fd); }
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line || !line.includes('user_message_chunk')) continue;
      let obj: any;
      try { obj = JSON.parse(line); } catch { continue; } // truncated tail line
      const update = obj?.params?.update ?? obj?.update;
      if (!update || update.sessionUpdate !== 'user_message_chunk') continue;
      const text = contentText(update.content).trim();
      if (text) return text;
    }
  } catch { /* ignore */ }
  return undefined;
}

/**
 * Discover resumable Grok sessions for `/adopt` import.
 * Most-recent first, capped to `limit`, excluding live ids.
 */
export async function discoverGrokSessions(
  limit: number,
  exclude?: ReadonlySet<string>,
): Promise<ResumableSession[]> {
  const root = grokSessionsRoot();
  if (limit <= 0) return [];

  type Cand = { sessionId: string; cwd: string; mtimeMs: number; title: string };
  const cands: Cand[] = [];

  let cwdBuckets: string[] = [];
  try { cwdBuckets = existsSync(root) ? readdirSync(root) : []; } catch { /* unified may still exist */ }

  for (const bucket of cwdBuckets) {
    if (bucket.endsWith('.sqlite') || bucket.endsWith('.lock')) continue;
    const bucketPath = join(root, bucket);
    let sessionIds: string[];
    try { sessionIds = readdirSync(bucketPath); } catch { continue; }
    let cwd = '';
    try { cwd = decodeURIComponent(bucket); } catch { cwd = bucket; }

    for (const sessionId of sessionIds) {
      if (exclude?.has(sessionId)) continue;
      if (!SESSION_UUID_RE.test(sessionId)) continue;
      const summaryPath = join(bucketPath, sessionId, 'summary.json');
      if (!existsSync(summaryPath)) continue;
      let mtimeMs = 0;
      try { mtimeMs = statSync(summaryPath).mtimeMs; } catch { continue; }

      let title = '';
      let summaryCwd = cwd;
      try {
        const raw = JSON.parse(readFileSync(summaryPath, 'utf8')) as any;
        title = String(raw?.generated_title || raw?.session_summary || '').trim();
        const infoCwd = raw?.info?.cwd;
        if (typeof infoCwd === 'string' && infoCwd) summaryCwd = infoCwd;
      } catch { /* title optional */ }

      // Prefer first real user_message_chunk for title when summary empty;
      // also filter botmux-spawned sessions. Bounded head read — see
      // readFirstUserChunk.
      const updatesPath = join(bucketPath, sessionId, 'updates.jsonl');
      const firstPrompt = existsSync(updatesPath) ? readFirstUserChunk(updatesPath) : undefined;
      if (firstPrompt) {
        if (looksLikeBotmuxPrompt(firstPrompt)) continue;
        // grok has injectsSessionContext=true, so an envelope-less bare
        // (replyDelivery=transcript + solo) follow-up is just the user text
        // followed by <botmux_formatting>; strip that internal block (#2716)
        // before it becomes the picker title.
        if (!title) title = truncateTitle(stripBotmuxDisplayBlocks(firstPrompt));
      }

      cands.push({
        sessionId,
        cwd: summaryCwd,
        mtimeMs,
        title: title || sessionId.slice(0, 8),
      });
    }
  }

  const unifiedRoot = grokUnifiedSessionsRoot();
  let unifiedIds: string[] = [];
  try { unifiedIds = readdirSync(unifiedRoot); } catch { /* no unified store */ }
  for (const sessionId of unifiedIds) {
    if (!SESSION_UUID_RE.test(sessionId) || exclude?.has(sessionId)) continue;
    const location = locateGrokUnifiedTranscript(sessionId);
    if (!location || location.empty || location.meta.isArchived) continue;
    const inspection = inspectGrokUnifiedSession(location.path);
    if (!inspection || inspection.isSubagent) continue;
    if (inspection.firstUserText) {
      if (looksLikeBotmuxPrompt(inspection.firstUserText)) continue;
    }
    const cwd = location.meta.workspacePaths[0] ?? '';
    const cand: Cand = {
      sessionId,
      cwd,
      mtimeMs: location.freshnessMs,
      title: truncateTitle(stripBotmuxDisplayBlocks(location.meta.title || inspection.firstUserText || ''))
        || sessionId.slice(0, 8),
    };
    const old = cands.findIndex(candidate => candidate.sessionId === sessionId);
    if (old < 0) cands.push(cand);
    else if (cand.mtimeMs >= cands[old]!.mtimeMs) cands[old] = cand;
  }

  cands.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return cands.slice(0, limit).map((c) => ({
    cliSessionId: c.sessionId,
    cwd: c.cwd,
    title: c.title,
    lastActivityAt: Math.round(c.mtimeMs),
  }));
}

/** Encode helper re-export for adapters that need the bucket name. */
export { encodeGrokCwd };
