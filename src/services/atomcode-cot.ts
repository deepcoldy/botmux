import type { CotEntry } from '../types.js';
import {
  COT_SUBJECT_MAX_CHARS,
  subjectFromArgsString,
  subjectFromInputObject,
} from './cot-subject.js';

const MAX_TEXT_CHARS = 16_000;
const MAX_TOOL_ID_CHARS = 512;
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

export interface AtomcodeCotMarker {
  entries: CotEntry[];
  turnId?: string;
  dispatchAttempt?: number;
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

/** Truncate without splitting a UTF-16 surrogate pair, appending an ellipsis when cut. */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

function appendBounded(current: string, delta: string, max: number): string {
  if (!delta || current.length >= max) return current;
  const remaining = max - current.length;
  if (delta.length <= remaining) return current + delta;
  let end = remaining;
  const last = delta.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${current}${delta.slice(0, end)}`;
}

/** Normalize a tool call id to a bounded non-empty string consistently across
 *  `tool_call` and `tool_call_update` so pairing stays intact under the id cap. */
function normalizeToolId(raw: unknown): string | undefined {
  if (!nonEmptyString(raw)) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length <= MAX_TOOL_ID_CHARS) return trimmed;
  let end = MAX_TOOL_ID_CHARS;
  const last = trimmed.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return trimmed.slice(0, end);
}

/** Find a clean streaming split boundary (newline, sentence punctuation, or target length)
 *  so token-by-token reasoning deltas coalesce into readable timeline nodes. */
function readyTextBoundary(text: string): number {
  const newline = text.lastIndexOf('\n');
  if (newline >= 0) return newline + 1;
  for (let i = text.length - 1; i >= 0; i--) {
    if ('。！？!?'.includes(text[i])) return i + 1;
    if (text[i] === '.' && (i + 1 === text.length || /\s/.test(text[i + 1]))) return i + 1;
  }
  if (text.length < STREAM_CHUNK_TARGET_CHARS) return 0;
  let end = STREAM_CHUNK_TARGET_CHARS;
  const space = text.lastIndexOf(' ', end);
  if (space > end / 2) return space + 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return end;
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
 *  sentence/paragraph boundaries, holds assistant text until a valid `tool_call`
 *  proves it is interim narration (never leaking the final reply into CoT), and
 *  tracks open tool IDs so duplicate starts are ignored and open calls settle on flush. */
export class AtomcodeCotCollector {
  private thoughtBuf = '';
  private thoughtTruncated = false;
  private thoughtMessageId?: string;
  private messageBuf = '';
  private messageTruncated = false;
  private messageId?: string;
  private readonly activeToolIds = new Set<string>();
  private readonly completedToolIds = new Set<string>();
  /** Latest ACP replacement values for active calls; terminal frames inherit only omitted fields. */
  private readonly toolOutputUpdates = new Map<string, { content?: unknown; rawOutput?: unknown }>();
  private lastPlanText?: string;

  observe(update: unknown): CotEntry[] {
    if (!isRecord(update) || typeof update.sessionUpdate !== 'string') return [];
    const kind = update.sessionUpdate;

    if (kind === 'agent_thought_chunk') {
      if (!isRecord(update.content) || update.content.type !== 'text' || typeof update.content.text !== 'string') {
        return [];
      }
      const entries: CotEntry[] = [];
      const id = typeof update.messageId === 'string' ? update.messageId : undefined;
      if (id && this.thoughtMessageId && id !== this.thoughtMessageId) {
        this.drainThought(entries);
      }
      this.thoughtMessageId = id;
      const beforeLen = this.thoughtBuf.length;
      const next = appendBounded(this.thoughtBuf, update.content.text, MAX_TEXT_CHARS);
      if (next.length - beforeLen < update.content.text.length) this.thoughtTruncated = true;
      this.thoughtBuf = next;
      // Drain all ready segments so a large single chunk does not stall behind the first boundary.
      while (this.thoughtBuf.length > 0) {
        const boundary = readyTextBoundary(this.thoughtBuf);
        if (boundary <= 0) break;
        const rawChunk = this.thoughtBuf.slice(0, boundary).trim();
        this.thoughtBuf = this.thoughtBuf.slice(boundary);
        const exhausted = this.thoughtBuf.length === 0;
        const wasTruncated = exhausted && this.thoughtTruncated;
        if (exhausted) this.thoughtTruncated = false;
        if (rawChunk) {
          const text = wasTruncated && !rawChunk.endsWith('…')
            ? `${rawChunk.length > MAX_TEXT_CHARS ? truncate(rawChunk, MAX_TEXT_CHARS) : `${rawChunk}…`}`
            : truncate(rawChunk, MAX_TEXT_CHARS);
          entries.push({ kind: 'thinking', text });
        }
      }
      return entries;
    }

    if (kind === 'agent_message_chunk') {
      if (!isRecord(update.content) || update.content.type !== 'text' || typeof update.content.text !== 'string') {
        return [];
      }
      const entries: CotEntry[] = [];
      this.drainThought(entries);
      const id = typeof update.messageId === 'string' ? update.messageId : undefined;
      if (id && id !== this.messageId) {
        this.messageBuf = '';
        this.messageTruncated = false;
      }
      this.messageId = id;
      const beforeLen = this.messageBuf.length;
      const next = appendBounded(this.messageBuf, update.content.text, MAX_TEXT_CHARS);
      if (next.length - beforeLen < update.content.text.length) this.messageTruncated = true;
      this.messageBuf = next;
      return entries;
    }

    if (kind === 'tool_call') {
      // Validate toolCallId before draining buffered assistant text so malformed
      // tool_call frames cannot prematurely emit the final reply into CoT.
      const id = normalizeToolId(update.toolCallId);
      if (!id) return [];
      const terminalStatus = update.status === 'completed' || update.status === 'failed';
      // Duplicate starts and duplicate terminal frames are not a new model round:
      // ignore them without draining either buffer. A non-terminal frame after
      // completion is deliberate sequential id reuse and must remain admissible.
      if ((this.activeToolIds.has(id) && !terminalStatus)
        || (this.completedToolIds.has(id) && terminalStatus)) return [];
      const entries: CotEntry[] = [];
      this.drainThought(entries);
      // A new tool call proves buffered assistant text is interim narration, not the final answer.
      this.drainInterimMessage(entries);
      if (!this.activeToolIds.has(id)) {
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
        entries.push({ kind: 'tool_result', id, result });
      }
      return entries;
    }

    if (kind === 'tool_call_update') {
      const id = normalizeToolId(update.toolCallId);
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
      entries.push({ kind: 'tool_result', id, result });
      return entries;
    }

    if (kind === 'plan') {
      const entries: CotEntry[] = [];
      this.drainThought(entries);
      const planText = formatPlanText(update.entries);
      if (planText && planText !== this.lastPlanText) {
        this.lastPlanText = planText;
        entries.push({ kind: 'thinking', text: planText });
      }
      return entries;
    }

    return [];
  }

  /** Flush trailing reasoning and close any still-open tool nodes at turn end
   *  without emitting the final assistant reply. */
  flush(): CotEntry[] {
    const entries: CotEntry[] = [];
    this.drainThought(entries);
    for (const id of this.activeToolIds) {
      entries.push({ kind: 'tool_result', id, result: '' });
    }
    this.thoughtMessageId = undefined;
    this.messageBuf = '';
    this.messageTruncated = false;
    this.messageId = undefined;
    this.activeToolIds.clear();
    this.completedToolIds.clear();
    this.toolOutputUpdates.clear();
    this.lastPlanText = undefined;
    return entries;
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
    const truncated = this.thoughtTruncated;
    this.thoughtBuf = '';
    this.thoughtTruncated = false;
    if (!text) return;
    out.push({
      kind: 'thinking',
      text: truncated && !text.endsWith('…') ? `${text}…` : truncate(text, MAX_TEXT_CHARS),
    });
  }

  private drainInterimMessage(out: CotEntry[]): void {
    const text = this.messageBuf.trim();
    const truncated = this.messageTruncated;
    this.messageBuf = '';
    this.messageTruncated = false;
    if (!text) return;
    out.push({
      kind: 'text',
      text: truncated && !text.endsWith('…') ? `${text}…` : truncate(text, MAX_TEXT_CHARS),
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
