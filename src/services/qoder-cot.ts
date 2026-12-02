import { createHash } from 'node:crypto';
import type { CotEntry } from '../types.js';
import {
  COT_SUBJECT_MAX_CHARS,
  collapseSubject,
  subjectFromArgsString,
  subjectFromInputObject,
} from './cot-subject.js';

const MAX_TEXT_CHARS = 16_000;
const MAX_TOOL_ID_CHARS = 512;
const TOOL_ID_HASH_HEX_LEN = 16;
const MAX_MESSAGE_ID_CHARS = 128;
const MAX_TOOL_ARGS_CHARS = 600;
const MAX_TOOL_RESULT_CHARS = 800;
const MAX_TOOL_NAME_CHARS = 120;
const MAX_TURN_ID_CHARS = 256;
const MAX_ENTRIES = 32;
const MAX_PAYLOAD_BYTES = 256 * 1024;
// Reserve envelope headroom for worst-case JSON-escaped turnId (256 chars) + dispatchAttempt metadata.
const DEFAULT_ENVELOPE_HEADROOM_BYTES = 2_048;
const BATCH_PAYLOAD_LIMIT_BYTES = MAX_PAYLOAD_BYTES - DEFAULT_ENVELOPE_HEADROOM_BYTES;
const STREAM_CHUNK_TARGET_CHARS = 240;
const MAX_PLAN_ITEMS = 20;
// Cap buffered pre-tool segments so a pathological tool-less stream stays memory-bounded.
const MAX_PENDING_BEFORE_TOOL = 64;
// Cap pre-arrived updates for unseen tool IDs (out-of-order / resumed mid-tool) so noisy IDs stay bounded.
const MAX_PENDING_UNSEEN_TOOL_UPDATES = 64;
const MAX_DIFF_MEASURE_CHARS = 256 * 1024;
const MAX_DIFF_PATH_CHARS = 240;

export const QODER_COT_LIMITS = {
  textChars: MAX_TEXT_CHARS,
  toolIdChars: MAX_TOOL_ID_CHARS,
  messageIdChars: MAX_MESSAGE_ID_CHARS,
  toolArgsChars: MAX_TOOL_ARGS_CHARS,
  toolResultChars: MAX_TOOL_RESULT_CHARS,
  toolNameChars: MAX_TOOL_NAME_CHARS,
  turnIdChars: MAX_TURN_ID_CHARS,
  maxEntries: MAX_ENTRIES,
  payloadBytes: MAX_PAYLOAD_BYTES,
  batchPayloadLimitBytes: BATCH_PAYLOAD_LIMIT_BYTES,
  maxPlanItems: MAX_PLAN_ITEMS,
  maxPendingBeforeTool: MAX_PENDING_BEFORE_TOOL,
} as const;

export interface QoderCotMarker {
  entries: CotEntry[];
  turnId?: string;
  dispatchAttempt?: number;
}

export interface QoderCotBatchEnvelope {
  turnId?: string;
  dispatchAttempt?: number;
}

interface PendingSegment {
  kind: 'text' | 'thinking';
  messageId?: string;
  text: string;
  truncated: boolean;
  /** Sealed segments (e.g. `plan` checklists) must not merge with later thought deltas. */
  sealed?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Return a UTF-16 surrogate-safe prefix end index `<= max`. */
function safeSliceEnd(text: string, max: number): number {
  if (text.length <= max) return text.length;
  let end = max;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return end;
}

/** Truncate without splitting a UTF-16 surrogate pair, appending an ellipsis when cut. */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, safeSliceEnd(text, max))}…`;
}

function appendBounded(current: string, delta: string, max: number): string {
  if (!delta || current.length >= max) return current;
  const remaining = max - current.length;
  if (delta.length <= remaining) return current + delta;
  return `${current}${delta.slice(0, safeSliceEnd(delta, remaining))}`;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function hashedToolId(rawId: string, digest: string): string {
  const suffix = `~${digest.slice(0, TOOL_ID_HASH_HEX_LEN)}`;
  const prefixEnd = safeSliceEnd(rawId, MAX_TOOL_ID_CHARS - suffix.length);
  return `${rawId.slice(0, prefixEnd)}${suffix}`;
}

/** Initial display ID for a raw tool ID. Collision ownership is resolved by the collector. */
function normalizeToolId(rawId: string, rawKey: string): string {
  return rawId.length <= MAX_TOOL_ID_CHARS ? rawId : hashedToolId(rawId, rawKey);
}

/** Whether `cliId` identifies the trusted Qoder ACP runner. Strictly gated on the
 *  canonical `'qodercli'` CLI ID so aliases or non-ACP runners cannot widen the OSC trust boundary. */
export function isQoderCliId(cliId: string | undefined): boolean {
  return cliId === 'qodercli';
}

/** Bounded identity key used only for messageId equality. Prefixes keep raw and hashed
 *  namespaces disjoint, while avoiding another unbounded retained string per segment. */
export function messageIdentityKey(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  return raw.length <= MAX_MESSAGE_ID_CHARS ? `r:${raw}` : `h:${sha256(raw)}`;
}

/** Find a clean streaming split boundary within `<= MAX_TEXT_CHARS` (newline,
 *  sentence punctuation, or target length) so token-by-token reasoning deltas
 *  coalesce into readable nodes without dropping content past 16k on large frames. */
function readyTextBoundary(text: string): number {
  const limit = safeSliceEnd(text, MAX_TEXT_CHARS);
  const newline = text.lastIndexOf('\n', limit - 1);
  if (newline >= 0) return newline + 1;
  for (let i = limit - 1; i >= 0; i--) {
    if ('。！？!?'.includes(text[i])) return i + 1;
    if (text[i] === '.' && (i + 1 === text.length || /\s/.test(text[i + 1]))) return i + 1;
  }
  if (text.length < STREAM_CHUNK_TARGET_CHARS) return 0;
  // When an unpunctuated chunk already exceeds MAX_TEXT_CHARS, cut near `limit`
  // instead of 240 chars so rescanning stays O(N) rather than O(N * 16k / 240).
  const target = text.length > MAX_TEXT_CHARS ? limit : safeSliceEnd(text, STREAM_CHUNK_TARGET_CHARS);
  const space = text.lastIndexOf(' ', target - 1);
  if (space > target / 2) return space + 1;
  return target;
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

function formatRawArgs(rawInput: unknown): string {
  if (typeof rawInput === 'string') return rawInput;
  if (rawInput !== undefined) return safeJsonStringify(rawInput);
  return '';
}

function resolveExplicitQoderToolName(update: Record<string, unknown>): string | undefined {
  const meta = isRecord(update._meta) ? update._meta : undefined;
  const qoderMeta = meta && isRecord(meta.qoder) ? meta.qoder : undefined;
  if (qoderMeta && nonEmptyString(qoderMeta.toolName)) {
    return truncate(collapseSubject(qoderMeta.toolName), MAX_TOOL_NAME_CHARS);
  }
  const kind = nonEmptyString(update.kind) ? collapseSubject(update.kind) : '';
  if (kind && kind !== 'other') {
    return truncate(kind, MAX_TOOL_NAME_CHARS);
  }
  if (nonEmptyString(update.title)) {
    return truncate(collapseSubject(update.title), MAX_TOOL_NAME_CHARS);
  }
  return undefined;
}

/** Resolve the display tool name from Qoder ACP metadata first (`_meta.qoder.toolName`),
 *  then non-generic ACP `kind`, then `title`, falling back to `'tool'`. */
export function resolveQoderToolName(update: Record<string, unknown>): string {
  return resolveExplicitQoderToolName(update) ?? 'tool';
}

function splitDiffLines(text: string): string[] {
  const normalized = text.endsWith('\n') ? text.slice(0, -1) : text;
  if (normalized.length === 0) return [];
  return normalized.split('\n');
}

/** Produce a compact single-line summary for an ACP `{ type: "diff", path, oldText, newText }`
 *  content block so CoT cards show the edited path + add/edit/delete label without dumping
 *  large raw file contents. */
export function summarizeQoderDiffBlock(block: Record<string, unknown>): string | undefined {
  const rawPath = nonEmptyString(block.path) ? collapseSubject(block.path) : '';
  const oldText = typeof block.oldText === 'string' ? block.oldText : undefined;
  const newText = typeof block.newText === 'string' ? block.newText : undefined;
  if (!rawPath && oldText === undefined && newText === undefined) return undefined;

  const path = rawPath ? truncate(rawPath, MAX_DIFF_PATH_CHARS) : 'file';
  const hasOld = oldText !== undefined && oldText.length > 0;
  const hasNew = newText !== undefined && newText.length > 0;

  if (!hasOld && hasNew) {
    if (newText.length > MAX_DIFF_MEASURE_CHARS) return `add ${path}`;
    const added = splitDiffLines(newText).length;
    return added > 0 ? `add ${path} (+${added})` : `add ${path}`;
  }
  if (hasOld && !hasNew) {
    if (oldText.length > MAX_DIFF_MEASURE_CHARS) return `delete ${path}`;
    const removed = splitDiffLines(oldText).length;
    return removed > 0 ? `delete ${path} (-${removed})` : `delete ${path}`;
  }
  if (hasOld && hasNew) {
    // Check length budget BEFORE string equality so multi-MB equal-length diffs stay O(1).
    if (oldText.length + newText.length > MAX_DIFF_MEASURE_CHARS || oldText === newText) {
      return `edit ${path}`;
    }
    const oldLines = splitDiffLines(oldText);
    const newLines = splitDiffLines(newText);
    let start = 0;
    const minLen = Math.min(oldLines.length, newLines.length);
    while (start < minLen && oldLines[start] === newLines[start]) start++;
    let oldEnd = oldLines.length;
    let newEnd = newLines.length;
    while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
      oldEnd--;
      newEnd--;
    }
    const added = newEnd - start;
    const removed = oldEnd - start;
    if (added > 0 && removed > 0) return `edit ${path} (+${added}/-${removed})`;
    if (added > 0) return `edit ${path} (+${added})`;
    if (removed > 0) return `edit ${path} (-${removed})`;
    return `edit ${path}`;
  }
  return `edit ${path}`;
}

function firstLocationPath(locations: unknown): string {
  if (!Array.isArray(locations)) return '';
  for (const loc of locations) {
    if (isRecord(loc) && nonEmptyString(loc.path)) {
      return collapseSubject(loc.path);
    }
  }
  return '';
}

function firstDiffPath(content: unknown): string {
  if (!Array.isArray(content)) return '';
  for (const item of content) {
    if (isRecord(item) && item.type === 'diff' && nonEmptyString(item.path)) {
      return collapseSubject(item.path);
    }
  }
  return '';
}

function resolveQoderToolSubject(update: Record<string, unknown>, toolName: string): string {
  const rawInput = update.rawInput;
  let rawSubject = isRecord(rawInput)
    ? subjectFromInputObject(rawInput)
    : typeof rawInput === 'string'
      ? subjectFromArgsString(rawInput)
      : '';
  if (!rawSubject) rawSubject = firstLocationPath(update.locations);
  if (!rawSubject) rawSubject = firstDiffPath(update.content);
  if (!rawSubject && nonEmptyString(update.title)) {
    const collapsedTitle = collapseSubject(update.title);
    if (collapsedTitle !== toolName && truncate(collapsedTitle, MAX_TOOL_NAME_CHARS) !== toolName) {
      rawSubject = collapsedTitle;
    }
  }
  return rawSubject ? truncate(rawSubject, COT_SUBJECT_MAX_CHARS) : '';
}

function extractToolResultText(content: unknown, rawOutput?: unknown): string {
  const parts: string[] = [];
  let collectedChars = 0;
  // Results are always truncated to MAX_TOOL_RESULT_CHARS; stop joining once past the cap.
  const collectLimit = MAX_TOOL_RESULT_CHARS + 2;
  if (Array.isArray(content)) {
    for (const item of content) {
      if (collectedChars >= collectLimit) break;
      if (!isRecord(item)) continue;
      let part = '';
      // ACP v1 ToolCallContent wraps ContentBlock under `{ type: 'content', content: { type: 'text', text } }`.
      if (item.type === 'content' && isRecord(item.content)
        && item.content.type === 'text' && typeof item.content.text === 'string') {
        part = item.content.text;
      } else if (item.type === 'diff') {
        part = summarizeQoderDiffBlock(item) ?? '';
      } else if (item.type === 'text' && typeof item.text === 'string') {
        part = item.text;
      }
      if (part.length > 0) {
        parts.push(part);
        collectedChars += part.length + 1;
      }
    }
  }
  if (parts.length > 0) return parts.join('\n');
  if (typeof rawOutput === 'string' && rawOutput.length > 0) return rawOutput;
  if (rawOutput !== undefined && rawOutput !== null) return safeJsonStringify(rawOutput);
  return '';
}

function formatPlanText(entries: unknown): string | undefined {
  if (!Array.isArray(entries) || entries.length === 0) return undefined;
  const lines: string[] = [];
  for (const item of entries) {
    if (lines.length >= MAX_PLAN_ITEMS) break;
    if (!isRecord(item) || !nonEmptyString(item.content)) continue;
    const marker = item.status === 'completed' ? '[x]'
      : item.status === 'in_progress' ? '[~]'
        : '[ ]';
    lines.push(`- ${marker} ${item.content.replace(/\s+/g, ' ').trim()}`);
  }
  if (lines.length === 0) return undefined;
  return truncate(`计划进度：\n${lines.join('\n')}`, MAX_TEXT_CHARS);
}

/** Per-turn (or generation-fenced persistent) collector converting `qodercli --acp`
 *  `session/update` notifications into BotMux cosmetic `CotEntry` batches.
 *
 *  - Buffers streaming thought deltas to sentence/paragraph boundaries.
 *  - Holds assistant text until a genuinely new `tool_call` proves interim narration,
 *    never leaking the final reply on `flush()`.
 *  - Extracts Qoder's real tool name from `_meta.qoder.toolName` before falling back
 *    to `kind` / `title`, and summarizes `diff` content blocks cleanly without dumping
 *    massive file contents.
 *  - Enforces a monotonic turn generation fence (`beginTurn` / `abort`) so late chunks
 *    arriving after `session/cancel` cannot leak into the aborted turn or the next turn. */
export class QoderCotCollector {
  private gen = 0;
  private aborted = false;
  private thoughtBuf = '';
  private thoughtMessageId?: string;
  /** Ordered segments buffered once an unconfirmed assistant message arrives:
   *  preserved across messageIds, emitted wholesale on a new `tool_call`, drained
   *  thinking-only before terminal results (text stays pending), or filtered to
   *  `thinking` only on `flush()`. */
  private pendingBeforeTool: PendingSegment[] = [];
  private readonly activeToolIds = new Set<string>();
  private readonly completedToolIds = new Set<string>();
  /** Raw SHA-256 ↔ display ID ownership keeps normalized/raw ID aliases distinct
   *  without retaining arbitrarily long raw tool IDs for the rest of the turn. */
  private readonly toolIdByRawHash = new Map<string, string>();
  private readonly toolIdOwnerById = new Map<string, string>();
  /** Latest ACP replacement values for active calls (and bounded pre-arrived updates
   *  for unseen tool IDs); terminal frames inherit only omitted fields. */
  private readonly toolOutputUpdates = new Map<string, { content?: unknown; rawOutput?: unknown }>();
  /** Bounded pre-arrived metadata for non-terminal `tool_call_update` frames that
   *  arrive before any `tool_call` for the same ID (out-of-order or resumed mid-tool). */
  private readonly unseenToolMeta = new Map<string, { name?: string; rawArgs?: string; subject?: string }>();
  private lastPlanText?: string;

  /** Current monotonic turn generation fence token. */
  get generation(): number {
    return this.gen;
  }

  /** True when the current turn was aborted via `abort()` and not yet replaced by `beginTurn()`. */
  get isAborted(): boolean {
    return this.aborted;
  }

  /** Start a fresh turn generation, clearing any prior buffered state and un-aborting.
   *  Returns the new generation token to pass to `observe` / `flush` / `abort`. */
  beginTurn(): number {
    this.gen += 1;
    this.aborted = false;
    this.clearTurnState();
    return this.gen;
  }

  /** Fence off the active turn (e.g. on `session/cancel` or turn abort). Drops all
   *  buffered state and advances the generation so late chunks or delayed flushes
   *  from the cancelled turn are ignored fail-closed.
   *  Returns `false` if `expectedGeneration` does not match the current generation. */
  abort(expectedGeneration?: number): boolean {
    if (expectedGeneration !== undefined && expectedGeneration !== this.gen) {
      return false;
    }
    this.aborted = true;
    this.gen += 1;
    this.clearTurnState();
    return true;
  }

  observe(update: unknown, expectedGeneration?: number): CotEntry[] {
    if (this.aborted) return [];
    if (expectedGeneration !== undefined && expectedGeneration !== this.gen) return [];
    if (!isRecord(update) || typeof update.sessionUpdate !== 'string') return [];
    const kind = update.sessionUpdate;

    if (kind === 'agent_thought_chunk') {
      if (!isRecord(update.content) || update.content.type !== 'text' || typeof update.content.text !== 'string'
        || update.content.text.length === 0) {
        return [];
      }
      const id = messageIdentityKey(update.messageId);
      // Once an unconfirmed assistant message is buffered, hold trailing thought
      // chunks behind it so wire order (`text` -> `thinking`) is preserved if a
      // tool call follows, while flush() still emits only the `thinking` parts.
      if (this.pendingBeforeTool.length > 0) {
        this.appendPendingThought(id, update.content.text);
        return [];
      }
      const entries: CotEntry[] = [];
      if (id && this.thoughtMessageId && id !== this.thoughtMessageId) {
        this.drainThought(entries);
      }
      if (id || !this.thoughtBuf) this.thoughtMessageId = id;
      this.thoughtBuf += update.content.text;
      // Split on natural boundaries BEFORE capping each emitted segment so large
      // single chunks produce the same timeline as split streaming deltas.
      while (this.thoughtBuf.length > 0) {
        const boundary = readyTextBoundary(this.thoughtBuf);
        if (boundary <= 0) break;
        const rawChunk = this.thoughtBuf.slice(0, boundary).trim();
        this.thoughtBuf = this.thoughtBuf.slice(boundary);
        if (rawChunk) {
          entries.push({ kind: 'thinking', text: truncate(rawChunk, MAX_TEXT_CHARS) });
        }
      }
      return entries;
    }

    if (kind === 'agent_message_chunk') {
      if (!isRecord(update.content) || update.content.type !== 'text' || typeof update.content.text !== 'string'
        || update.content.text.length === 0) {
        return [];
      }
      const entries: CotEntry[] = [];
      this.drainThought(entries);
      const delta = update.content.text;
      const id = messageIdentityKey(update.messageId);
      if (!delta.trim()) {
        const tail = this.pendingBeforeTool.at(-1);
        const continuesText = tail && !tail.sealed && tail.kind === 'text'
          && (!id || !tail.messageId || tail.messageId === id);
        // Whitespace cannot become visible final-reply text on its own. Preserve it
        // only when it joins an existing text segment; do not defer subsequent thoughts.
        if (!continuesText) return entries;
      }
      this.appendPendingMessage(id, delta);
      return entries;
    }

    if (kind === 'tool_call') {
      // Validate toolCallId before draining buffered assistant text so malformed
      // tool_call frames cannot prematurely emit the final reply into CoT.
      const id = this.resolveToolId(update.toolCallId);
      if (!id) return [];
      const terminalStatus = update.status === 'completed' || update.status === 'failed';
      // Duplicate starts and duplicate terminal frames are not a new model round:
      // ignore them without draining either buffer. A non-terminal frame after
      // completion is deliberate sequential id reuse and must remain admissible.
      if ((this.activeToolIds.has(id) && !terminalStatus)
        || (this.completedToolIds.has(id) && terminalStatus)) return [];
      const entries: CotEntry[] = [];
      this.drainThought(entries);
      if (!this.activeToolIds.has(id)) {
        // Only a genuinely new tool call proves buffered assistant text is interim narration.
        this.drainPendingBeforeTool(entries, true);
        const name = resolveQoderToolName(update);
        const rawArgs = formatRawArgs(update.rawInput);
        // Extract the single-line subject BEFORE truncating args so large write/heredoc payloads keep their path/command.
        const subject = resolveQoderToolSubject(update, name);
        entries.push({
          kind: 'tool_call',
          id,
          name,
          args: truncate(rawArgs, MAX_TOOL_ARGS_CHARS),
          ...(subject ? { subject } : {}),
        });
        const wasCompleted = this.completedToolIds.delete(id);
        const hadPreArrived = this.unseenToolMeta.delete(id);
        // Clear any prior-call cache on sequential ID reuse; preserve pre-arrived output
        // only when a non-terminal `tool_call_update` arrived before this `tool_call`.
        if (wasCompleted || !hadPreArrived) {
          this.toolOutputUpdates.delete(id);
        }
        if (!terminalStatus) {
          this.activeToolIds.add(id);
          if (update.content !== undefined || update.rawOutput !== undefined) {
            this.rememberToolOutputUpdate(id, update);
          }
        }
      }
      if (terminalStatus) {
        this.activeToolIds.delete(id);
        this.completedToolIds.add(id);
        this.unseenToolMeta.delete(id);
        const output = this.takeToolOutput(id, update);
        const text = extractToolResultText(output.content, output.rawOutput);
        const result = text
          ? truncate(text, MAX_TOOL_RESULT_CHARS)
          : update.status === 'failed' ? 'failed' : '';
        // Thinking/plan arrived before this terminal frame and can be released without
        // exposing assistant text; keep text pending for a future new tool or flush().
        this.drainPendingThinking(entries);
        entries.push({ kind: 'tool_result', id, result });
      }
      return entries;
    }

    if (kind === 'tool_call_update') {
      const id = this.resolveToolId(update.toolCallId);
      const terminalStatus = update.status === 'completed' || update.status === 'failed';
      // Match duplicate terminal tool_call handling: no buffered text is released.
      if (id && terminalStatus && !this.activeToolIds.has(id) && this.completedToolIds.has(id)) return [];
      const entries: CotEntry[] = [];
      this.drainThought(entries);
      if (!id) return entries;
      if (!terminalStatus) {
        // title/rawInput may also change, but emitted CoT calls are append-only;
        // retain their initial display metadata and cache only terminal-output inputs.
        if (this.activeToolIds.has(id)) {
          this.rememberToolOutputUpdate(id, update);
        } else if (!this.completedToolIds.has(id)) {
          // Out-of-order or resumed mid-tool update before any `tool_call`: cache bounded
          // output + display metadata without emitting a premature bare tool_call or leaking text.
          this.rememberUnseenToolUpdate(id, update);
        }
        return entries;
      }
      const wasActive = this.activeToolIds.delete(id);
      this.completedToolIds.add(id);
      const unseenMeta = this.unseenToolMeta.get(id);
      this.unseenToolMeta.delete(id);
      const output = this.takeToolOutput(id, update);
      const text = extractToolResultText(output.content, output.rawOutput);
      const result = text
        ? truncate(text, MAX_TOOL_RESULT_CHARS)
        : update.status === 'failed' ? 'failed' : '';
      // Keep terminal updates in the same thinking/plan → result order as tool_call.
      // Never drain buffered assistant text here; only a real `tool_call` proves interim narration.
      this.drainPendingThinking(entries);
      if (!wasActive) {
        // Synthesize a paired tool_call when a terminal tool_call_update settles an unseen
        // tool (e.g. out-of-order or resumed mid-tool) so the CoT renderer never gets an orphan tool_result.
        const name = resolveExplicitQoderToolName(update) ?? unseenMeta?.name ?? 'tool';
        const rawArgs = update.rawInput !== undefined
          ? formatRawArgs(update.rawInput)
          : (unseenMeta?.rawArgs ?? '');
        const resolvedSubject = resolveQoderToolSubject(update, name);
        const subject = resolvedSubject
          || (unseenMeta?.subject && unseenMeta.subject !== name ? unseenMeta.subject : '');
        entries.push({
          kind: 'tool_call',
          id,
          name,
          args: truncate(rawArgs, MAX_TOOL_ARGS_CHARS),
          ...(subject ? { subject } : {}),
        });
      }
      entries.push({ kind: 'tool_result', id, result });
      return entries;
    }

    if (kind === 'plan') {
      const planText = formatPlanText(update.entries);
      if (!planText || planText === this.lastPlanText) {
        const entries: CotEntry[] = [];
        this.drainThought(entries);
        return entries;
      }
      this.lastPlanText = planText;
      if (this.pendingBeforeTool.length > 0) {
        // Keep plan updates behind buffered text/thinking so wire order stays intact
        // both when a tool_call follows and when flush() emits only thinking entries.
        this.pushPendingSegment({ kind: 'thinking', text: planText, truncated: false, sealed: true });
        return [];
      }
      const entries: CotEntry[] = [];
      this.drainThought(entries);
      entries.push({ kind: 'thinking', text: planText });
      return entries;
    }

    return [];
  }

  /** Flush trailing reasoning and close any still-open tool nodes at turn end
   *  without emitting the final assistant reply. Respects the turn generation fence. */
  flush(expectedGeneration?: number): CotEntry[] {
    if (this.aborted) return [];
    if (expectedGeneration !== undefined && expectedGeneration !== this.gen) return [];
    const entries: CotEntry[] = [];
    this.drainThought(entries);
    this.drainPendingBeforeTool(entries, false);
    for (const id of this.activeToolIds) {
      entries.push({ kind: 'tool_result', id, result: '' });
    }
    this.clearTurnState();
    this.gen += 1;
    return entries;
  }

  private clearTurnState(): void {
    this.thoughtBuf = '';
    this.thoughtMessageId = undefined;
    this.pendingBeforeTool = [];
    this.activeToolIds.clear();
    this.completedToolIds.clear();
    this.toolIdByRawHash.clear();
    this.toolIdOwnerById.clear();
    this.toolOutputUpdates.clear();
    this.unseenToolMeta.clear();
    this.lastPlanText = undefined;
  }

  private resolveToolId(raw: unknown): string | undefined {
    if (!nonEmptyString(raw)) return undefined;
    const rawId = raw.trim();
    const rawKey = sha256(rawId);
    const existing = this.toolIdByRawHash.get(rawKey);
    if (existing) return existing;

    let candidate = normalizeToolId(rawId, rawKey);
    for (let attempt = 0; ; attempt++) {
      const owner = this.toolIdOwnerById.get(candidate);
      if (owner === undefined || owner === rawKey) {
        this.toolIdByRawHash.set(rawKey, candidate);
        this.toolIdOwnerById.set(candidate, rawKey);
        return candidate;
      }
      // A normalized ID may itself be another valid raw ID. Allocate a bounded,
      // deterministic alternate instead of deduplicating two different raw IDs.
      candidate = hashedToolId(rawId, sha256(`botmux:qoder-tool-id:${rawKey}:${attempt}`));
    }
  }

  private pushPendingSegment(segment: PendingSegment): void {
    if (this.pendingBeforeTool.length >= MAX_PENDING_BEFORE_TOOL) {
      this.pendingBeforeTool.shift();
    }
    this.pendingBeforeTool.push(segment);
  }

  private appendPendingMessage(id: string | undefined, delta: string): void {
    const tail = this.pendingBeforeTool.at(-1);
    const sameSegment = tail && !tail.sealed && tail.kind === 'text' && (!id || !tail.messageId || tail.messageId === id);
    if (sameSegment) {
      if (id) tail.messageId = id;
      // Once a segment is truncated (including after dropping a surrogate pair at MAX_TEXT_CHARS),
      // do not graft subsequent deltas past the cut point.
      if (tail.truncated) return;
      const beforeLen = tail.text.length;
      const next = appendBounded(tail.text, delta, MAX_TEXT_CHARS);
      if (next.length - beforeLen < delta.length) tail.truncated = true;
      tail.text = next;
      return;
    }
    const text = appendBounded('', delta, MAX_TEXT_CHARS);
    this.pushPendingSegment({
      kind: 'text',
      messageId: id,
      text,
      truncated: text.length < delta.length,
    });
  }

  private appendPendingThought(id: string | undefined, delta: string): void {
    const tail = this.pendingBeforeTool.at(-1);
    const sameSegment = tail && !tail.sealed && tail.kind === 'thinking' && (!id || !tail.messageId || tail.messageId === id);
    const effectiveId = id ?? (sameSegment ? tail.messageId : undefined);
    let combined: string;
    if (sameSegment) {
      combined = tail.text + delta;
      this.pendingBeforeTool.pop();
    } else {
      combined = delta;
    }
    // Split oversized chunks at natural boundaries first so even post-message
    // thought segments stay packetization-independent and <= MAX_TEXT_CHARS.
    while (combined.length > MAX_TEXT_CHARS) {
      const boundary = readyTextBoundary(combined);
      const cut = boundary > 0 ? boundary : safeSliceEnd(combined, MAX_TEXT_CHARS);
      const part = combined.slice(0, cut);
      combined = combined.slice(cut);
      if (part.trim()) {
        this.pushPendingSegment({ kind: 'thinking', messageId: effectiveId, text: part, truncated: false });
      }
    }
    this.pushPendingSegment({ kind: 'thinking', messageId: effectiveId, text: combined, truncated: false });
  }

  private drainPendingBeforeTool(out: CotEntry[], includeText: boolean): void {
    if (this.pendingBeforeTool.length === 0) return;
    const segments = this.pendingBeforeTool;
    this.pendingBeforeTool = [];
    for (const seg of segments) {
      if (seg.kind === 'text' && !includeText) continue;
      this.emitPendingSegment(out, seg);
    }
  }

  private drainPendingThinking(out: CotEntry[]): void {
    if (this.pendingBeforeTool.length === 0) return;
    const segments = this.pendingBeforeTool;
    this.pendingBeforeTool = [];
    for (const seg of segments) {
      if (seg.kind === 'text') {
        this.pendingBeforeTool.push(seg);
      } else {
        this.emitPendingSegment(out, seg);
      }
    }
  }

  private emitPendingSegment(out: CotEntry[], seg: PendingSegment): void {
    const text = seg.text.trim();
    if (!text) return;
    out.push({
      kind: seg.kind,
      text: seg.truncated && !text.endsWith('…') ? `${text}…` : truncate(text, MAX_TEXT_CHARS),
    });
  }

  private rememberUnseenToolUpdate(id: string, update: Record<string, unknown>): void {
    if (!this.unseenToolMeta.has(id) && this.unseenToolMeta.size >= MAX_PENDING_UNSEEN_TOOL_UPDATES) {
      const oldest = this.unseenToolMeta.keys().next().value;
      if (oldest !== undefined) {
        this.unseenToolMeta.delete(oldest);
        if (!this.activeToolIds.has(oldest)) this.toolOutputUpdates.delete(oldest);
      }
    }
    const prev = this.unseenToolMeta.get(id) ?? {};
    const explicitName = resolveExplicitQoderToolName(update);
    const name = explicitName ?? prev.name;
    const rawArgs = update.rawInput !== undefined ? formatRawArgs(update.rawInput) : prev.rawArgs;
    const nextSubject = resolveQoderToolSubject(update, name ?? 'tool');
    const subject = nextSubject || prev.subject;
    this.unseenToolMeta.set(id, {
      ...(name !== undefined ? { name } : {}),
      ...(rawArgs !== undefined ? { rawArgs } : {}),
      ...(subject ? { subject } : {}),
    });
    if (update.content !== undefined || update.rawOutput !== undefined) {
      this.rememberToolOutputUpdate(id, update);
    }
  }

  private rememberToolOutputUpdate(id: string, update: Record<string, unknown>): void {
    const cached = this.toolOutputUpdates.get(id) ?? {};
    // ACP content replaces the collection rather than appending; explicit null/[] clears it.
    if (update.content !== undefined) cached.content = update.content;
    if (update.rawOutput !== undefined) cached.rawOutput = update.rawOutput;
    this.toolOutputUpdates.set(id, cached);
  }

  private takeToolOutput(id: string, update: Record<string, unknown>): { content: unknown; rawOutput: unknown } {
    const cached = this.toolOutputUpdates.get(id);
    this.toolOutputUpdates.delete(id);
    return {
      content: update.content !== undefined ? update.content : cached?.content,
      rawOutput: update.rawOutput !== undefined ? update.rawOutput : cached?.rawOutput,
    };
  }

  private drainThought(out: CotEntry[]): void {
    const text = this.thoughtBuf.trim();
    this.thoughtBuf = '';
    this.thoughtMessageId = undefined;
    if (!text) return;
    out.push({
      kind: 'thinking',
      text: truncate(text, MAX_TEXT_CHARS),
    });
  }
}

/** Split CoT entries into marker batches that satisfy both entry-count and UTF-8
 *  byte limits (including envelope headroom for turnId/dispatchAttempt metadata). */
export function batchQoderCotEntries(
  entries: readonly CotEntry[],
  envelope?: QoderCotBatchEnvelope,
): CotEntry[][] {
  if (entries.length === 0) return [];
  const baseEnvelope = envelope
    ? {
        entries: [] as CotEntry[],
        ...(envelope.turnId !== undefined ? { turnId: envelope.turnId } : {}),
        ...(envelope.dispatchAttempt !== undefined ? { dispatchAttempt: envelope.dispatchAttempt } : {}),
      }
    : undefined;
  const baseBytes = Buffer.byteLength(
    baseEnvelope ? JSON.stringify(baseEnvelope) : '{"entries":[]}',
    'utf8',
  );
  const limitBytes = baseEnvelope ? MAX_PAYLOAD_BYTES : BATCH_PAYLOAD_LIMIT_BYTES;
  const batches: CotEntry[][] = [];
  let current: CotEntry[] = [];
  let currentBytes = baseBytes;
  for (const entry of entries) {
    const rawEntryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8');
    if (baseBytes + rawEntryBytes > limitBytes) continue;
    const commaBytes = current.length > 0 ? 1 : 0;
    if (current.length > 0 && (current.length >= MAX_ENTRIES || currentBytes + commaBytes + rawEntryBytes > limitBytes)) {
      batches.push(current);
      current = [];
      currentBytes = baseBytes;
    }
    current.push(entry);
    currentBytes += (current.length > 1 ? 1 : 0) + rawEntryBytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** Validate a Qoder runner `cot` OSC 777 control frame before admitting it into
 *  the worker's CoT timeline. Rejects non-Qoder sessions, extra fields, and
 *  oversized or malformed entries fail-closed. */
export function normalizeQoderCotMarker(
  cliId: string | undefined,
  payload: unknown,
): QoderCotMarker | undefined {
  if (!isQoderCliId(cliId)) return undefined;
  if (!isPlainObject(payload)) return undefined;
  if (Object.keys(payload).some(key => key !== 'entries' && key !== 'turnId' && key !== 'dispatchAttempt')) {
    return undefined;
  }
  let turnId: string | undefined;
  if (Object.hasOwn(payload, 'turnId')) {
    const rawTurnId = payload.turnId;
    if (!nonEmptyString(rawTurnId) || rawTurnId.length > MAX_TURN_ID_CHARS) {
      return undefined;
    }
    turnId = rawTurnId;
  }
  let dispatchAttempt: number | undefined;
  if (Object.hasOwn(payload, 'dispatchAttempt')) {
    const rawAttempt = payload.dispatchAttempt;
    if (typeof rawAttempt !== 'number'
      || !Number.isSafeInteger(rawAttempt)
      || rawAttempt < 0) {
      return undefined;
    }
    dispatchAttempt = rawAttempt;
  }
  const rawEntries = Object.hasOwn(payload, 'entries') ? payload.entries : undefined;
  if (!Array.isArray(rawEntries) || rawEntries.length === 0 || rawEntries.length > MAX_ENTRIES) {
    return undefined;
  }
  const entries: CotEntry[] = [];
  for (const value of rawEntries) {
    if (!isPlainObject(value)) return undefined;
    const entryKind = Object.hasOwn(value, 'kind') ? value.kind : undefined;
    if (entryKind === 'thinking' || entryKind === 'text') {
      const text = Object.hasOwn(value, 'text') ? value.text : undefined;
      if (!nonEmptyString(text) || text.length > MAX_TEXT_CHARS + 1
        || Object.keys(value).some(key => key !== 'kind' && key !== 'text')) {
        return undefined;
      }
      entries.push({ kind: entryKind, text });
      continue;
    }
    if (entryKind === 'tool_call') {
      const id = Object.hasOwn(value, 'id') ? value.id : undefined;
      const name = Object.hasOwn(value, 'name') ? value.name : undefined;
      const args = Object.hasOwn(value, 'args') ? value.args : undefined;
      const hasSubject = Object.hasOwn(value, 'subject');
      const subject = hasSubject ? value.subject : undefined;
      if (!nonEmptyString(id) || id.length > MAX_TOOL_ID_CHARS
        || !nonEmptyString(name) || name.length > MAX_TOOL_NAME_CHARS + 1
        || typeof args !== 'string' || args.length > MAX_TOOL_ARGS_CHARS + 1
        || (hasSubject && (typeof subject !== 'string' || subject.length > COT_SUBJECT_MAX_CHARS + 1))
        || Object.keys(value).some(key => !['kind', 'id', 'name', 'args', 'subject'].includes(key))) {
        return undefined;
      }
      entries.push({
        kind: 'tool_call',
        id,
        name,
        args,
        ...(typeof subject === 'string' ? { subject } : {}),
      });
      continue;
    }
    if (entryKind === 'tool_result') {
      const id = Object.hasOwn(value, 'id') ? value.id : undefined;
      const result = Object.hasOwn(value, 'result') ? value.result : undefined;
      if (!nonEmptyString(id) || id.length > MAX_TOOL_ID_CHARS
        || typeof result !== 'string' || result.length > MAX_TOOL_RESULT_CHARS + 1
        || Object.keys(value).some(key => !['kind', 'id', 'result'].includes(key))) {
        return undefined;
      }
      entries.push({ kind: 'tool_result', id, result });
      continue;
    }
    return undefined;
  }
  const normalized: QoderCotMarker = {
    entries,
    ...(turnId !== undefined ? { turnId } : {}),
    ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > MAX_PAYLOAD_BYTES) return undefined;
  return normalized;
}
