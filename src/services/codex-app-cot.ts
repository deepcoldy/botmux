import { containsMemoryCitationTag, stripTrailingMemoryCitationAndSentinel } from './bridge-fallback-gate.js';
import type { CotEntry } from '../types.js';
import { CODEX_APP_CONTROL_COT_PAYLOAD_MAX_BYTES } from '../utils/codex-app-control.js';

const THINKING_MAX_CHARS = 2_000;
const TOOL_ARGS_MAX_CHARS = 600;
const TOOL_RESULT_MAX_CHARS = 1_200;
const THINKING_MAX_BYTES = 2_200;
const TOOL_ARGS_MAX_BYTES = 600;
const TOOL_RESULT_MAX_BYTES = 1_200;
const TOOL_NAME_MAX_BYTES = 120;
const STREAM_CHUNK_TARGET_CHARS = 120;

// UTF-16 slice that never leaves a dangling high surrogate at the cut.
function sliceWhole(text: string, end: number): string {
  const prefix = text.slice(0, end);
  const last = prefix.charCodeAt(prefix.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? prefix.slice(0, -1) : prefix;
}

function bounded(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length <= max) return text;
  const prefix = sliceWhole(text, max - 1);
  return prefix.endsWith('…') ? prefix : `${prefix}…`;
}

function boundedRaw(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value : '';
  if (text.length <= max) return text;
  const prefix = sliceWhole(text, max - 1);
  return prefix.endsWith('…') ? prefix : `${prefix}…`;
}

function capUtf8Detailed(text: string, maxBytes: number): { text: string; syntheticEllipsis: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, syntheticEllipsis: false };
  }
  const ellipsis = '…';
  let result = '';
  let bytes = Buffer.byteLength(ellipsis, 'utf8');
  for (const character of text) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (bytes + characterBytes > maxBytes) break;
    result += character;
    bytes += characterBytes;
  }
  if (result.endsWith(ellipsis)) {
    return { text: result, syntheticEllipsis: false };
  }
  return { text: `${result}${ellipsis}`, syntheticEllipsis: true };
}

function capUtf8(text: string, maxBytes: number): string {
  return capUtf8Detailed(text, maxBytes).text;
}

function boundedUtf8(value: unknown, maxChars: number, maxBytes: number): string {
  return capUtf8(bounded(value, maxChars), maxBytes);
}

// Authoritative completed text shares the stream's leading-trimmed coordinates
// (leading whitespace stripped before capping; internal and trailing whitespace
// preserved until emission) so `startsWith` and `emitted` stay aligned while
// over-long leading whitespace runs can never fill the head cap with "…" and
// drop the real tail (or shadow `item.text` fallback).
function boundedAuthoritative(value: unknown, maxChars: number, maxBytes: number): string {
  const text = typeof value === 'string' ? value.trimStart() : '';
  if (!text) return '';
  return capUtf8(boundedRaw(text, maxChars), maxBytes);
}

function json(value: unknown, max: number): string {
  if (value === undefined) return '';
  try {
    return bounded(typeof value === 'string' ? value : JSON.stringify(value), max);
  } catch {
    return '';
  }
}

function toolJson(value: unknown): string {
  return boundedUtf8(json(value, TOOL_ARGS_MAX_CHARS), TOOL_ARGS_MAX_CHARS, TOOL_ARGS_MAX_BYTES);
}

function itemId(item: Record<string, unknown>): string {
  return typeof item.id === 'string' && item.id.length > 0 ? item.id : '';
}

function fileChangeArgs(item: Record<string, unknown>): string {
  const paths = (Array.isArray(item.changes) ? item.changes : [])
    .map(change => change && typeof change === 'object' ? (change as Record<string, unknown>).path : undefined)
    .filter((path): path is string => typeof path === 'string' && path.length > 0);
  if (paths.length === 0) return '';
  return toolJson({ path: paths.length === 1 ? paths[0] : `${paths.length} files: ${paths.join(', ')}` });
}

function toolCall(item: Record<string, unknown>): CotEntry | undefined {
  const id = itemId(item);
  if (!id) return undefined;
  switch (item.type) {
    case 'commandExecution':
      return { kind: 'tool_call', id, name: 'shell', args: toolJson({ command: item.command }) };
    case 'fileChange':
      return { kind: 'tool_call', id, name: 'apply_patch', args: fileChangeArgs(item) };
    case 'mcpToolCall':
      return {
        kind: 'tool_call',
        id,
        name: boundedUtf8(
          [item.server, item.tool].filter(value => typeof value === 'string' && value).join('.') || 'mcp_tool',
          120,
          TOOL_NAME_MAX_BYTES,
        ),
        args: toolJson(item.arguments ?? item.args),
      };
    case 'dynamicToolCall':
      return {
        kind: 'tool_call',
        id,
        name: boundedUtf8(item.tool ?? item.name, 120, TOOL_NAME_MAX_BYTES) || 'tool',
        args: toolJson(item.arguments ?? item.args),
      };
    case 'webSearch':
      return { kind: 'tool_call', id, name: 'web_search', args: toolJson(item.query ?? item.action) };
    case 'imageView':
      return { kind: 'tool_call', id, name: 'image_view', args: toolJson(item.path ?? item) };
    default:
      return undefined;
  }
}

function durationLabel(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '';
  return value < 1_000 ? `${Math.round(value)}ms` : `${(value / 1_000).toFixed(value < 10_000 ? 1 : 0)}s`;
}

function toolSucceeded(item: Record<string, unknown>): boolean {
  if (typeof item.success === 'boolean') return item.success;
  if (typeof item.exitCode === 'number') return item.exitCode === 0;
  return item.status !== 'failed' && item.status !== 'declined' && item.error == null;
}

function compactToolOutput(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : json(value, TOOL_RESULT_MAX_CHARS);
  if (!raw) return '';
  const lines = raw.split('\n');
  let compact = raw;
  if (lines.length > 12) {
    const omitted = lines.length - 9;
    compact = [...lines.slice(0, 6), `… (+${omitted} lines) …`, ...lines.slice(-3)].join('\n');
  }
  return boundedUtf8(compact, TOOL_RESULT_MAX_CHARS, TOOL_RESULT_MAX_BYTES);
}

function toolResult(item: Record<string, unknown>): CotEntry | undefined {
  const id = itemId(item);
  if (!id || !['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall'].includes(String(item.type))) {
    return undefined;
  }
  const duration = durationLabel(item.durationMs);
  const status = `${toolSucceeded(item) ? '✓' : '✗'}${duration ? ` ${duration}` : ''}`;
  const output = compactToolOutput(
    item.aggregatedOutput ?? item.result ?? item.contentItems ?? item.output ?? item.error,
  );
  return {
    kind: 'tool_result',
    id,
    result: boundedUtf8(
      output ? `${status}\n${output}` : status,
      TOOL_RESULT_MAX_CHARS,
      TOOL_RESULT_MAX_BYTES,
    ),
  };
}

function reasoningSummaryBlocks(item: Record<string, unknown>): string[] {
  const rawBlocks: unknown[] = Array.isArray(item.summary) ? item.summary : [];
  return rawBlocks
    .map(block => typeof block === 'string'
      ? block
      : block && typeof block === 'object'
        ? (block as Record<string, unknown>).text
        : '')
    .filter((text): text is string => typeof text === 'string');
}

function completedReasoningText(item: Record<string, unknown>): string {
  // Strip leading whitespace on each block before capping so neither a
  // whitespace-only block nor an over-long leading whitespace prefix can cap
  // into "…" and hide real text or the `item.text` fallback. Internal and
  // trailing whitespace stay raw until emission to match `state.full`.
  const blocks = reasoningSummaryBlocks(item)
    .map(text => text.trimStart())
    .filter(text => text.length > 0)
    .map(text => boundedRaw(text, THINKING_MAX_CHARS));
  const summary = blocks.join('\n\n');
  return boundedAuthoritative(summary || item.text, THINKING_MAX_CHARS, THINKING_MAX_BYTES);
}

// Legacy streams without summary indices trim only the global leading run.
// Preserve their raw block coordinates for completion alignment; indexed
// streams use the per-block-trimmed completedReasoningText candidate instead.
function rawReasoningText(item: Record<string, unknown>): string {
  const summary = reasoningSummaryBlocks(item).filter(text => text.length > 0).join('\n\n');
  return summary || (typeof item.text === 'string' ? item.text : '');
}

function stripSyntheticCapEllipsis(text: string): string {
  return text.endsWith('…') ? text.slice(0, -1) : text;
}

function countNonWhitespace(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (!/\s/.test(text[i])) count += 1;
  }
  return count;
}

function alignNonWhitespacePrefix(prefix: string, target: string): number | undefined {
  let targetIdx = 0;
  for (let i = 0; i < prefix.length; i++) {
    const ch = prefix[i];
    if (/\s/.test(ch)) continue;
    while (targetIdx < target.length && /\s/.test(target[targetIdx])) {
      targetIdx += 1;
    }
    if (targetIdx >= target.length || target[targetIdx] !== ch) {
      return undefined;
    }
    targetIdx += 1;
  }
  return targetIdx;
}

function recoverNormalizedTail(
  streamedFull: string,
  emitted: number,
  normalized: string,
  aligned: string,
  trailingMarkerSynthetic: boolean,
  emittedSnapshot?: string,
): string | undefined {
  if (!normalized) return undefined;
  const streamedBase = stripSyntheticCapEllipsis(streamedFull);
  const capPoisoned =
    (streamedFull.endsWith('…') || aligned.endsWith('…')) &&
    countNonWhitespace(stripSyntheticCapEllipsis(normalized)) > countNonWhitespace(streamedBase);
  const alignmentFailed =
    !normalized.startsWith(streamedFull) && !aligned.startsWith(streamedFull);
  if (!capPoisoned && !alignmentFailed) return undefined;

  // Verify the entire streamed content (excluding a confirmed synthetic cap
  // marker, or any cap ellipsis when cap-poisoned) is a non-whitespace prefix
  // of the authoritative normalized text so we never overwrite unrelated
  // streamed content or duplicate already-emitted characters.
  const prefixToVerify = (capPoisoned || trailingMarkerSynthetic) ? streamedBase : streamedFull;
  if (alignNonWhitespacePrefix(prefixToVerify, normalized) === undefined) {
    return undefined;
  }
  const offsetPrefix = emittedSnapshot !== undefined
    ? emittedSnapshot
    : (() => {
        const clampedEmitted = Math.min(emitted, streamedFull.length);
        const emittedSlice = streamedFull.slice(0, clampedEmitted);
        // Only a CONFIRMED synthetic cap marker may be dropped from the consumed
        // prefix. A real "…" the model wrote and the stream already emitted must
        // be kept, or the offset lands before it and completion re-emits "…Tail.".
        return trailingMarkerSynthetic && clampedEmitted === streamedFull.length
          ? stripSyntheticCapEllipsis(emittedSlice)
          : emittedSlice;
      })();
  const offset = alignNonWhitespacePrefix(offsetPrefix, normalized);
  if (offset === undefined) return undefined;
  return normalized.slice(offset).trim();
}

interface TextStreamState {
  full: string;
  emitted: number;
  summaryIndex?: number;
  summaryStarted?: boolean;
  // Whether `full` currently ends with a "…" that was appended by a length/byte
  // cap (synthetic), as opposed to a real ellipsis in the model's text. Needed
  // so completion alignment only drops a confirmed marker, never emitted prose.
  capped?: boolean;
  // Whether this stream has already dropped characters due to char/byte capping.
  // Once truncated, further deltas must not be appended (preventing embedded
  // synthetic "…" markers or splicing later prose onto a shortened prefix).
  truncated?: boolean;
  // Exact already-emitted raw prefix snapshot captured if capping shrank or
  // overwrote part of `full.slice(0, emitted)`. Guarantees completion alignment
  // neither overshoots nor re-emits already-delivered characters.
  emittedSnapshot?: string;
}

function readyTextBoundary(text: string, trailingWhitespace: boolean): number {
  const paragraph = text.lastIndexOf('\n');
  if (paragraph >= 0) return paragraph + 1;
  for (let index = text.length - 1; index >= 0; index--) {
    const char = text[index];
    if (char === '。' || char === '！' || char === '？') return index + 1;
    // ASCII `!`/`?` occur inside tokens such as `MR!36014`, `a!=b` or a
    // `?query` URL. Only whitespace or a non-ASCII (e.g. CJK) character proves
    // a sentence end; a trailing one waits for the next delta (or completion)
    // so a token split across deltas stays intact.
    if (char === '!' || char === '?') {
      const next = text[index + 1];
      if (next !== undefined && (/\s/.test(next) || next.charCodeAt(0) > 0x7e)) return index + 1;
      continue;
    }
    if (char !== '.') continue;
    // A delta ending in "3." may continue with "79.0". Wait for more text
    // or item completion, unless the delta already supplied a word break.
    if (index + 1 === text.length && !trailingWhitespace && /\d/.test(text[index - 1])) continue;
    if (index + 1 === text.length || /\s/.test(text[index + 1])) return index + 1;
  }
  if (text.length < STREAM_CHUNK_TARGET_CHARS) return 0;
  const space = text.lastIndexOf(' ', STREAM_CHUNK_TARGET_CHARS);
  if (space > STREAM_CHUNK_TARGET_CHARS / 2) return space + 1;
  // At a delta boundary the same character can start a version or end a
  // token such as 120V or C++. Keep the whole token when it fits.
  const chunk = text.slice(0, STREAM_CHUNK_TARGET_CHARS);
  const tokenStart = chunk.search(/[\w.+-]+$/);
  if (tokenStart > 0) return tokenStart;
  // For an overlong identifier, confirm a possible numeric prefix before
  // splitting it off. Otherwise keep advancing even on a run of digits.
  if (tokenStart === 0 && /[vV+-]$/.test(chunk)) {
    if (text.length === chunk.length && !trailingWhitespace) return 0;
    if (/\d/.test(text.charAt(chunk.length))) return chunk.length - 1;
  }
  const numberStart = chunk.search(/[vV+-]?\d[\d.]*$/);
  return numberStart > 0 ? numberStart : STREAM_CHUNK_TARGET_CHARS;
}

/**
 * Converts Codex App Server's public progress events into Botmux's cosmetic
 * thinking timeline. It consumes public summaries, commentary, async notices,
 * and tool activity. Raw reasoning deltas and async questions stay out.
 */
export class CodexAppCotCollector {
  private readonly streams = new Map<string, TextStreamState>();
  private readonly messagePhases = new Map<string, unknown>();

  reset(): void {
    this.streams.clear();
    this.messagePhases.clear();
  }

  /** Flush every unfinished public stream once, then clear all turn state. */
  drain(): CotEntry[] {
    const entries = [...this.streams.keys()].flatMap(key =>
      this.completeStream(key, key.startsWith('reasoning:') ? 'thinking' : 'text'));
    this.reset();
    return entries;
  }

  private appendStream(key: string, delta: string): TextStreamState {
    const existing = this.streams.get(key);
    const state = existing ?? { full: '', emitted: 0 };
    // Once a stream has truncated characters due to char/byte capping, seal the
    // buffer so later smaller deltas (e.g. 1-byte ASCII chars after a 3-byte
    // UTF-8 byte cap left 1–2 bytes of slack) can never embed the synthetic "…"
    // mid-buffer, splice text across dropped characters, or clear `capped`.
    if (state.truncated) return state;
    // Strip leading whitespace before the first non-whitespace character enters
    // the stream so leading padding shares coordinates with boundedAuthoritative
    // and never consumes the head cap; once non-empty, keep deltas raw so
    // whitespace-only separator deltas remain intact.
    const nextDelta = state.full.length === 0 ? delta.trimStart() : delta;
    if (!nextDelta) return state;
    // Replicate the char then byte cap while recording whether the trailing "…"
    // is synthetic. `full` itself is identical to the previous cap pipeline.
    const previousFull = state.full;
    const merged = `${previousFull}${nextDelta}`;
    const charTruncated = merged.length > THINKING_MAX_CHARS;
    const charPrefix = charTruncated ? sliceWhole(merged, THINKING_MAX_CHARS - 1) : merged;
    const charSynthetic = charTruncated && !charPrefix.endsWith('…');
    const charBounded = charSynthetic ? `${charPrefix}…` : charPrefix;
    const byteTruncated = Buffer.byteLength(charBounded, 'utf8') > THINKING_MAX_BYTES;
    const byteCap = byteTruncated ? capUtf8Detailed(charBounded, THINKING_MAX_BYTES) : undefined;
    const nextFull = byteCap ? byteCap.text : charBounded;
    const trailingSynthetic = byteCap ? byteCap.syntheticEllipsis : charSynthetic;
    state.full = nextFull;
    // Re-capping can yield the verbatim same string when the dropped boundary
    // char and the appended marker are both "…" (a real ellipsis sitting exactly
    // at the cap limit). Its provenance must stay "real emitted prose", so keep
    // the previous flag rather than re-labeling it synthetic.
    if (!existing || nextFull !== previousFull) {
      state.capped = trailingSynthetic;
    }
    if (charTruncated || byteTruncated) {
      state.truncated = true;
      // Byte-capping reserves 3 bytes for "…" and can shrink `full` or overwrite
      // already-emitted trailing characters. Snapshot the exact already-emitted
      // prefix and clamp `emitted` so completion alignment never overshoots or
      // duplicates already-delivered text.
      if (state.emitted > 0 && (!existing || nextFull !== previousFull)) {
        const preservedRealLen = state.capped && nextFull.endsWith('…')
          ? nextFull.length - 1
          : nextFull.length;
        if (state.emitted > preservedRealLen) {
          state.emittedSnapshot = previousFull.slice(0, state.emitted);
          state.emitted = nextFull.length;
        }
      }
    }
    if (!existing) this.streams.set(key, state);
    return state;
  }

  private completeStream(
    key: string,
    kind: 'thinking' | 'text',
    authoritativeText = '',
    rawAuthoritative?: string,
  ): CotEntry[] {
    const state = this.streams.get(key) ?? { full: '', emitted: 0 };
    // Cap-safe, per-block-trimmed candidate for output and for a stream that
    // only differs by edge normalization.
    const normalized = boundedAuthoritative(authoritativeText, THINKING_MAX_CHARS, THINKING_MAX_BYTES);
    // Legacy deltas without block indices preserve later blocks' leading
    // spaces, so keep a global-trim-only candidate for their coordinates.
    const aligned = rawAuthoritative !== undefined
      ? boundedAuthoritative(rawAuthoritative, THINKING_MAX_CHARS, THINKING_MAX_BYTES)
      : normalized;
    if (state.full) {
      // Prefer the cap-safe per-block-trimmed candidate whenever it shares the
      // stream prefix: it cannot be poisoned by a later block's over-long
      // leading whitespace that never entered the stream. Only when that
      // coordinate differs (the stream preserved a later block's leading
      // spaces as internal separators) fall back to the global-trim
      // stream-coordinate candidate. If long leading whitespace in a legacy
      // unindexed stream poisoned the shared cap or broke literal alignment,
      // safely align the already-emitted non-whitespace prefix onto the
      // cap-safe normalized candidate so real tail content is preserved.
      if (normalized && normalized.startsWith(state.full)) {
        state.full = normalized;
      } else {
        const recovered = recoverNormalizedTail(
          state.full,
          state.emitted,
          normalized,
          aligned,
          state.capped === true,
          state.emittedSnapshot,
        );
        if (recovered !== undefined) {
          this.streams.delete(key);
          return recovered ? [{ kind, text: recovered }] : [];
        }
        if (aligned && aligned.startsWith(state.full)) {
          state.full = aligned;
        }
      }
    } else {
      // No stream: the cap-safe trimmed candidate is the whole answer; the raw
      // candidate must not be used here because a whitespace-only raw block can
      // cap into a visible "…".
      state.full = normalized;
    }
    this.streams.delete(key);
    // A byte/char cap that shrank the buffer could clamp `emitted` to the
    // shortened length while the prefix fast path above replaced `full` with a
    // longer authoritative candidate. That clamped offset then points inside
    // text already streamed (e.g. a real "…b." tail cut by the cap), so slicing
    // it would re-emit a delivered suffix. Re-map the exact emitted snapshot
    // onto the final text; when it cannot align, do not speculate and emit
    // nothing more rather than duplicate content.
    if (state.emittedSnapshot !== undefined) {
      const snapshotOffset = alignNonWhitespacePrefix(state.emittedSnapshot, state.full);
      if (snapshotOffset === undefined) return [];
      state.emitted = snapshotOffset;
    }
    const text = state.full.slice(state.emitted).trim();
    return text ? [{ kind, text }] : [];
  }

  private streamReady(key: string, kind: 'thinking' | 'text', delta: string): CotEntry[] {
    const prevFull = this.streams.get(key)?.full ?? '';
    const state = this.appendStream(key, delta);
    if (state.full === prevFull) return [];
    // Never emit a synthetic cap marker "…" mid-stream: keep it deferred until
    // completion so authoritative recovery can replace it with the real tail
    // (while stream-only / truly over-cap completions still emit it at the end).
    const streamableFull = state.capped && state.full.endsWith('…')
      ? state.full.slice(0, -1)
      : state.full;
    if (state.emitted >= streamableFull.length) return [];
    const pending = streamableFull.slice(state.emitted);
    const boundary = readyTextBoundary(pending, /\s$/.test(delta) && !state.truncated);
    if (boundary === 0) return [];
    const text = pending.slice(0, boundary).trim();
    state.emitted += boundary;
    return text ? [{ kind, text }] : [];
  }

  private reasoningPart(key: string, index: number): TextStreamState {
    const state = this.streams.get(key) ?? { full: '', emitted: 0 };
    if (state.summaryIndex !== index) {
      state.summaryIndex = index;
      state.summaryStarted = false;
    }
    this.streams.set(key, state);
    return state;
  }

  observe(method: string, params: Record<string, unknown>): CotEntry[] {
    if (method === 'item/reasoning/summaryPartAdded') {
      const id = typeof params.itemId === 'string' ? params.itemId : '';
      if (id && Number.isSafeInteger(params.summaryIndex) && (params.summaryIndex as number) >= 0) {
        this.reasoningPart(`reasoning:${id}`, params.summaryIndex as number);
      }
      return [];
    }
    if (method === 'item/reasoning/summaryTextDelta') {
      const id = typeof params.itemId === 'string' ? params.itemId : '';
      let delta = typeof params.delta === 'string' ? params.delta : '';
      if (!id || !delta) return [];
      const key = `reasoning:${id}`;
      const index = Number.isSafeInteger(params.summaryIndex) && (params.summaryIndex as number) >= 0
        ? params.summaryIndex as number
        : this.streams.get(key)?.summaryIndex;
      if (index !== undefined) {
        const state = this.reasoningPart(key, index);
        if (!state.summaryStarted) {
          delta = delta.trimStart();
          if (!delta) return [];
          state.summaryStarted = true;
          // Insert a block separator only when real text arrives. Padding-only
          // deltas must not consume the shared cap or advance emitted offsets.
          if (state.full) delta = `\n\n${delta}`;
        }
      }
      return this.streamReady(key, 'thinking', delta);
    }
    if (method === 'item/agentMessage/delta') {
      const id = typeof params.itemId === 'string' ? params.itemId : '';
      const delta = typeof params.delta === 'string' ? params.delta : '';
      return id && delta && this.messagePhases.get(id) === 'commentary'
        ? this.streamReady(`message:${id}`, 'text', delta)
        : [];
    }

    const item = params.item;
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const record = item as Record<string, unknown>;

    if (method === 'item/started') {
      if (record.type === 'agentMessage' && record.delivery !== 'async') {
        this.messagePhases.set(itemId(record), record.phase);
      }
      const call = toolCall(record);
      return call ? [call] : [];
    }
    if (method !== 'item/completed') return [];

    if (record.type === 'reasoning') {
      const id = itemId(record);
      return this.completeStream(
        `reasoning:${id}`,
        'thinking',
        completedReasoningText(record),
        rawReasoningText(record),
      );
    }
    if (record.type === 'agentMessage') {
      const id = itemId(record);
      this.messagePhases.delete(id);
      const publicText = record.delivery === 'async' ? record.questions == null : record.phase === 'commentary';
      if (publicText) {
        return this.completeStream(
          `message:${id}`,
          'text',
          boundedAuthoritative(record.text, THINKING_MAX_CHARS, THINKING_MAX_BYTES),
        );
      }
      this.streams.delete(`message:${id}`);
      return [];
    }
    const result = toolResult(record);
    return result ? [result] : [];
  }
}

// Only the authoritative completed item is a card update. The CoT stream can
// contain partial sentences, tool data, summaries and asynchronous notices.
export function prepareCodexCommentaryMarker(turnId: string, method: string, item: unknown): CodexAppCotMarker | undefined {
  if (method !== 'item/completed' || !item || typeof item !== 'object') return;
  const message = item as Record<string, unknown>;
  if (message.type !== 'agentMessage' || message.phase !== 'commentary' || message.delivery === 'async'
    || message.questions != null || typeof message.text !== 'string') return;
  const text = boundedPublicCommentary(message.text);
  if (text) return prepareCodexAppCotMarker(turnId, [{ kind: 'text', text }]);
}

export function boundedPublicCommentary(input: string): string | undefined {
  const prose = stripTrailingMemoryCitationAndSentinel(input.trim());
  // Residual envelope (inline/malformed/cross-family/orphan open or close tag)
  // must never reach the public CoT card. Covers both Codex <oai-mem-citation>
  // and TRAE 0.223.0+ <trae-mem-citation>.
  if (containsMemoryCitationTag(prose)) return;
  // Cap by code point before the byte budget so a surrogate pair stays intact.
  const prefix = Array.from(prose.trim().slice(0, 802));
  let capped = prefix.join('');
  if (prefix.length > 400) {
    const head = prefix.slice(0, 399).join('');
    capped = head.endsWith('…') ? head : `${head}…`;
  }
  return boundedUtf8(capped, 800, 1200);
}

export interface CodexAppCotMarker {
  turnId: string;
  entries: CotEntry[];
}

function payloadBytes(payload: CodexAppCotMarker): number {
  return Buffer.byteLength(JSON.stringify(payload), 'utf8');
}

function fitEntryTextToPayload(
  payload: CodexAppCotMarker,
  entry: CotEntry,
  key: 'text' | 'args' | 'result',
): boolean {
  const original = (entry as unknown as Record<string, unknown>)[key];
  if (typeof original !== 'string' || !original) return false;
  const characters = [...original];
  let low = 0;
  let high = characters.length;
  let best = '';
  while (low <= high) {
    const count = Math.floor((low + high) / 2);
    const candidate = count === characters.length
      ? original
      : `${characters.slice(0, count).join('')}…`;
    (entry as unknown as Record<string, unknown>)[key] = candidate;
    if (payloadBytes(payload) <= CODEX_APP_CONTROL_COT_PAYLOAD_MAX_BYTES) {
      best = candidate;
      low = count + 1;
    } else {
      high = count - 1;
    }
  }
  (entry as unknown as Record<string, unknown>)[key] = best;
  return Boolean(best);
}

/**
 * Final producer-side boundary: fit the exact JSON payload that will be signed,
 * including JSON escaping and the real turn id, to the worker's shared budget.
 */
export function prepareCodexAppCotMarker(turnId: string, entries: CotEntry[]): CodexAppCotMarker | undefined {
  const payload: CodexAppCotMarker = {
    turnId,
    entries: entries.map(entry => ({ ...entry })),
  };
  if (payloadBytes(payload) > CODEX_APP_CONTROL_COT_PAYLOAD_MAX_BYTES) {
    for (let index = payload.entries.length - 1; index >= 0; index--) {
      const entry = payload.entries[index];
      const key = (entry.kind === 'thinking' || entry.kind === 'text') ? 'text' : entry.kind === 'tool_call' ? 'args' : 'result';
      fitEntryTextToPayload(payload, entry, key);
      if (payloadBytes(payload) <= CODEX_APP_CONTROL_COT_PAYLOAD_MAX_BYTES) break;
    }
  }
  return normalizeCodexAppCotMarker(payload);
}

/** Strictly validate the signed runner payload before it reaches Feishu. */
export function normalizeCodexAppCotMarker(payload: unknown): CodexAppCotMarker | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const record = payload as Record<string, unknown>;
  if (Object.keys(record).some(key => key !== 'turnId' && key !== 'entries')) return undefined;
  if (typeof record.turnId !== 'string' || record.turnId.length === 0 || record.turnId.length > 512) return undefined;
  if (!Array.isArray(record.entries) || record.entries.length === 0 || record.entries.length > 8) return undefined;
  if (Buffer.byteLength(JSON.stringify(record), 'utf8') > CODEX_APP_CONTROL_COT_PAYLOAD_MAX_BYTES) return undefined;
  const entries: CotEntry[] = [];
  for (const entry of record.entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
    const value = entry as Record<string, unknown>;
    if (value.kind === 'thinking' || value.kind === 'text') {
      if (typeof value.text !== 'string' || !value.text || value.text.length > THINKING_MAX_CHARS
          || Buffer.byteLength(value.text, 'utf8') > THINKING_MAX_BYTES
          || Object.keys(value).some(key => key !== 'kind' && key !== 'text')) return undefined;
      entries.push({ kind: value.kind, text: value.text });
      continue;
    }
    if (value.kind === 'tool_call') {
      if (typeof value.id !== 'string' || !value.id || value.id.length > 512
          || typeof value.name !== 'string' || !value.name || value.name.length > 120
          || Buffer.byteLength(value.name, 'utf8') > TOOL_NAME_MAX_BYTES
          || typeof value.args !== 'string' || value.args.length > TOOL_ARGS_MAX_CHARS
          || Buffer.byteLength(value.args, 'utf8') > TOOL_ARGS_MAX_BYTES
          || Object.keys(value).some(key => !['kind', 'id', 'name', 'args'].includes(key))) return undefined;
      entries.push({ kind: 'tool_call', id: value.id, name: value.name, args: value.args });
      continue;
    }
    if (value.kind === 'tool_result') {
      if (typeof value.id !== 'string' || !value.id || value.id.length > 512
          || typeof value.result !== 'string' || !value.result || value.result.length > TOOL_RESULT_MAX_CHARS
          || Buffer.byteLength(value.result, 'utf8') > TOOL_RESULT_MAX_BYTES
          || Object.keys(value).some(key => !['kind', 'id', 'result'].includes(key))) return undefined;
      entries.push({ kind: 'tool_result', id: value.id, result: value.result });
      continue;
    }
    return undefined;
  }
  return { turnId: record.turnId, entries };
}
