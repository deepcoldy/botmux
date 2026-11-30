import { createHash } from 'node:crypto';
import type { CotEntry } from '../types.js';
import {
  COT_SUBJECT_MAX_CHARS,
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
// Reserve envelope headroom for optional turnId + dispatchAttempt metadata on cot markers.
const BATCH_PAYLOAD_LIMIT_BYTES = MAX_PAYLOAD_BYTES - 512;
const STREAM_CHUNK_TARGET_CHARS = 240;
const MAX_PLAN_ITEMS = 20;
// Cap buffered pre-tool segments so a pathological tool-less stream stays memory-bounded.
const MAX_PENDING_BEFORE_TOOL = 64;

export interface AtomcodeCotMarker {
  entries: CotEntry[];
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
  const space = text.lastIndexOf(' ', target);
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

function extractToolResultText(content: unknown, rawOutput?: unknown): string {
  const parts: string[] = [];
  if (Array.isArray(content)) {
    for (const item of content) {
      if (!isRecord(item)) continue;
      // ACP v1 ToolCallContent wraps ContentBlock under `{ type: 'content', content: { type: 'text', text } }`.
      if (item.type === 'content' && isRecord(item.content)
        && item.content.type === 'text' && typeof item.content.text === 'string') {
        if (item.content.text.length > 0) parts.push(item.content.text);
        continue;
      }
      if (item.type === 'text' && typeof item.text === 'string' && item.text.length > 0) {
        parts.push(item.text);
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

/** Per-turn collector converting AtomCode ACP v1 `session/update` notifications
 *  into BotMux cosmetic `CotEntry` batches. Buffers streaming thought deltas to
 *  sentence/paragraph boundaries, holds assistant text until a new `tool_call`
 *  proves interim narration, and keeps subsequent thought/plan segments ordered
 *  across tool, terminal-result, and flush drains without leaking the final reply.
 *  Open tool IDs settle on flush. */
export class AtomcodeCotCollector {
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
  /** Latest ACP replacement values for active calls; terminal frames inherit only omitted fields. */
  private readonly toolOutputUpdates = new Map<string, { content?: unknown; rawOutput?: unknown }>();
  private lastPlanText?: string;

  observe(update: unknown): CotEntry[] {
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
      this.thoughtMessageId = id;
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
        const name = truncate(nonEmptyString(update.title) ? update.title.trim() : 'tool', MAX_TOOL_NAME_CHARS);
        const rawInput = update.rawInput;
        const rawArgs = typeof rawInput === 'string'
          ? rawInput
          : rawInput !== undefined ? safeJsonStringify(rawInput) : '';
        // Extract the single-line subject BEFORE truncating args so large write/heredoc payloads keep their path/command.
        const rawSubject = isRecord(rawInput)
          ? subjectFromInputObject(rawInput)
          : typeof rawInput === 'string' ? subjectFromArgsString(rawInput) : '';
        const subject = rawSubject ? truncate(rawSubject, COT_SUBJECT_MAX_CHARS) : '';
        entries.push({
          kind: 'tool_call',
          id,
          name,
          args: truncate(rawArgs, MAX_TOOL_ARGS_CHARS),
          ...(subject ? { subject } : {}),
        });
        this.completedToolIds.delete(id);
        this.toolOutputUpdates.delete(id);
        if (!terminalStatus) {
          this.activeToolIds.add(id);
        }
      }
      if (terminalStatus) {
        this.activeToolIds.delete(id);
        this.completedToolIds.add(id);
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
        if (this.activeToolIds.has(id)) this.rememberToolOutputUpdate(id, update);
        return entries;
      }
      this.activeToolIds.delete(id);
      this.completedToolIds.add(id);
      const output = this.takeToolOutput(id, update);
      const text = extractToolResultText(output.content, output.rawOutput);
      const result = text
        ? truncate(text, MAX_TOOL_RESULT_CHARS)
        : update.status === 'failed' ? 'failed' : '';
      // Keep terminal updates in the same thinking/plan → result order as tool_call.
      this.drainPendingThinking(entries);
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
   *  without emitting the final assistant reply. */
  flush(): CotEntry[] {
    const entries: CotEntry[] = [];
    this.drainThought(entries);
    this.drainPendingBeforeTool(entries, false);
    for (const id of this.activeToolIds) {
      entries.push({ kind: 'tool_result', id, result: '' });
    }
    this.thoughtMessageId = undefined;
    this.activeToolIds.clear();
    this.completedToolIds.clear();
    this.toolIdByRawHash.clear();
    this.toolIdOwnerById.clear();
    this.toolOutputUpdates.clear();
    this.lastPlanText = undefined;
    return entries;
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
      candidate = hashedToolId(rawId, sha256(`botmux:atomcode-tool-id:${rawKey}:${attempt}`));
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

  private rememberToolOutputUpdate(id: string, update: Record<string, unknown>): void {
    const cached = this.toolOutputUpdates.get(id) ?? {};
    // ACP content replaces the collection rather than appending; explicit null/[] clears it.
    if (Object.hasOwn(update, 'content')) cached.content = update.content;
    if (Object.hasOwn(update, 'rawOutput')) cached.rawOutput = update.rawOutput;
    this.toolOutputUpdates.set(id, cached);
  }

  private takeToolOutput(id: string, update: Record<string, unknown>): { content: unknown; rawOutput: unknown } {
    const cached = this.toolOutputUpdates.get(id);
    this.toolOutputUpdates.delete(id);
    return {
      content: Object.hasOwn(update, 'content') ? update.content : cached?.content,
      rawOutput: Object.hasOwn(update, 'rawOutput') ? update.rawOutput : cached?.rawOutput,
    };
  }

  private drainThought(out: CotEntry[]): void {
    const text = this.thoughtBuf.trim();
    this.thoughtBuf = '';
    if (!text) return;
    out.push({
      kind: 'thinking',
      text: truncate(text, MAX_TEXT_CHARS),
    });
  }
}

/** Split CoT entries into marker batches that satisfy both entry-count and UTF-8
 *  byte limits (including envelope headroom for turnId/dispatchAttempt metadata). */
export function batchAtomcodeCotEntries(entries: readonly CotEntry[]): CotEntry[][] {
  if (entries.length === 0) return [];
  const baseBytes = Buffer.byteLength('{"entries":[]}', 'utf8');
  const batches: CotEntry[][] = [];
  let current: CotEntry[] = [];
  let currentBytes = baseBytes;
  for (const entry of entries) {
    const rawEntryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8');
    if (baseBytes + rawEntryBytes > BATCH_PAYLOAD_LIMIT_BYTES) continue;
    const commaBytes = current.length > 0 ? 1 : 0;
    if (current.length > 0 && (current.length >= MAX_ENTRIES || currentBytes + commaBytes + rawEntryBytes > BATCH_PAYLOAD_LIMIT_BYTES)) {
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

/** Validate an AtomCode runner `cot` OSC control frame before admitting it into
 *  the worker's CoT timeline. Rejects non-AtomCode sessions, extra fields, and
 *  oversized or malformed entries fail-closed. */
export function normalizeAtomcodeCotMarker(
  cliId: string | undefined,
  payload: unknown,
): AtomcodeCotMarker | undefined {
  if (cliId !== 'atomcode') return undefined;
  if (!isPlainObject(payload)) return undefined;
  if (Object.keys(payload).some(key => key !== 'entries' && key !== 'turnId' && key !== 'dispatchAttempt')) {
    return undefined;
  }
  if ('turnId' in payload && (!nonEmptyString(payload.turnId) || payload.turnId.length > MAX_TURN_ID_CHARS)) {
    return undefined;
  }
  if ('dispatchAttempt' in payload
    && (typeof payload.dispatchAttempt !== 'number'
      || !Number.isSafeInteger(payload.dispatchAttempt)
      || payload.dispatchAttempt < 0)) {
    return undefined;
  }
  if (!Array.isArray(payload.entries) || payload.entries.length === 0 || payload.entries.length > MAX_ENTRIES) {
    return undefined;
  }
  const entries: CotEntry[] = [];
  for (const value of payload.entries) {
    if (!isPlainObject(value)) return undefined;
    if (value.kind === 'thinking' || value.kind === 'text') {
      if (!nonEmptyString(value.text) || value.text.length > MAX_TEXT_CHARS + 1
        || Object.keys(value).some(key => key !== 'kind' && key !== 'text')) {
        return undefined;
      }
      entries.push({ kind: value.kind, text: value.text });
      continue;
    }
    if (value.kind === 'tool_call') {
      if (!nonEmptyString(value.id) || value.id.length > MAX_TOOL_ID_CHARS
        || !nonEmptyString(value.name) || value.name.length > MAX_TOOL_NAME_CHARS + 1
        || typeof value.args !== 'string' || value.args.length > MAX_TOOL_ARGS_CHARS + 1
        || ('subject' in value && (typeof value.subject !== 'string' || value.subject.length > COT_SUBJECT_MAX_CHARS + 1))
        || Object.keys(value).some(key => !['kind', 'id', 'name', 'args', 'subject'].includes(key))) {
        return undefined;
      }
      entries.push({
        kind: 'tool_call',
        id: value.id,
        name: value.name,
        args: value.args,
        ...(typeof value.subject === 'string' ? { subject: value.subject } : {}),
      });
      continue;
    }
    if (value.kind === 'tool_result') {
      if (!nonEmptyString(value.id) || value.id.length > MAX_TOOL_ID_CHARS
        || typeof value.result !== 'string' || value.result.length > MAX_TOOL_RESULT_CHARS + 1
        || Object.keys(value).some(key => !['kind', 'id', 'result'].includes(key))) {
        return undefined;
      }
      entries.push({ kind: 'tool_result', id: value.id, result: value.result });
      continue;
    }
    return undefined;
  }
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_PAYLOAD_BYTES) return undefined;
  return {
    entries,
    ...(typeof payload.turnId === 'string' ? { turnId: payload.turnId } : {}),
    ...(typeof payload.dispatchAttempt === 'number' ? { dispatchAttempt: payload.dispatchAttempt } : {}),
  };
}
