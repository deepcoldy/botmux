import { closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { isSyntheticRolloutPreamble } from './codex-rollout-preamble.js';
import type { ResolvedTranscriptPath } from './transcript-resolver.js';

const scanBytes = 16 * 1024 * 1024;
const lineBytes = 4 * 1024 * 1024;
const maxBufferedTurns = 32;
const maxTraceTools = 256;
const noFollow = constants.O_NOFOLLOW | constants.O_NONBLOCK;

export type ArtifactCursor = {
  path: string; dev: number; ino: number; offset: number; skipLine?: boolean;
  // When more than one native turn appeared between settlements, retain only
  // offsets. Revisit the unresolved turns without republishing assigned ones.
  revisitFrom?: number;
  assigned?: number[];
};
type NativeCall = { callId: string; toolName: string; input: unknown; output?: unknown; status: 'ok' | 'error' | 'pending' };
type NativePrompt = { id?: string; text: string };
type NativeTurn = { from: number; prompt?: NativePrompt; calls: NativeCall[]; omitted: number };
type TraceSnapshot = { end: ArtifactCursor; from: number; bytes?: Buffer };
export type TranscriptArtifacts = {
  cursor: ArtifactCursor;
  prompt?: string;
  tools: NativeCall[];
  truncated: boolean;
  omittedTools: number;
  boundaryChanged?: true;
};

export function withTraceTranscript<T>(
  resolved: ResolvedTranscriptPath | null,
  read: (path: string, kind: string, fd: number) => T,
): T | undefined {
  if (!resolved) return;
  if (!lstatSync(resolved.path).isFile()) return;
  const path = realpathSync(resolved.path);
  if (resolved.writableTreeRoot) {
    const rel = relative(resolved.writableTreeRoot, resolved.path);
    const root = realpathSync(resolved.writableTreeRoot);
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) || path !== join(root, rel)) return;
  }
  const fd = openSync(path, constants.O_RDONLY | noFollow);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1
      || process.platform === 'linux' && readlinkSync(`/proc/self/fd/${fd}`) !== path) return;
    return read(path, resolved.kind, fd);
  } finally { closeSync(fd); }
}

export function traceTranscriptEnd(path: string, fd: number): ArtifactCursor {
  const { dev, ino, size: offset } = fstatSync(fd);
  const previous = Buffer.allocUnsafe(1);
  const skipLine = offset > 0 && readSync(fd, previous, 0, 1, offset - 1) === 1 && previous[0] !== 10;
  return { path, dev, ino, offset, ...(skipLine ? { skipLine: true } : {}) };
}

function continuesTranscript(previous: ArtifactCursor | undefined, end: ArtifactCursor): previous is ArtifactCursor {
  return previous?.path === end.path && previous.dev === end.dev && previous.ino === end.ino
    && previous.offset <= end.offset;
}

export function traceTranscriptSnapshot(path: string, fd: number, previous?: ArtifactCursor): TraceSnapshot {
  const { dev, ino, size: offset, mtimeMs, ctimeMs } = fstatSync(fd);
  const end = { path, dev, ino, offset };
  // An invalid persisted cursor requires a fresh checkpoint before any scan.
  if (previous && !continuesTranscript(previous, end)) return { end, from: offset };
  const start = previous?.revisitFrom ?? previous?.offset ?? 0;
  const from = Math.max(start, end.offset - scanBytes);
  const bytes = Buffer.allocUnsafe(end.offset - from);
  for (let read = 0; read < bytes.length;) {
    const count = readSync(fd, bytes, read, bytes.length - read, from + read);
    if (!count) return { end, from };
    read += count;
  }
  const current = fstatSync(fd);
  if (current.size !== end.offset || current.mtimeMs !== mtimeMs || current.ctimeMs !== ctimeMs) {
    return { end, from };
  }
  return { end, from, bytes };
}

function textBlocks(value: unknown): string | undefined {
  if (typeof value === 'string') return value || undefined;
  if (!Array.isArray(value)) return;
  return value.flatMap(block =>
    (block?.type === 'text' || block?.type === 'input_text') && typeof block.text === 'string' ? [block.text] : [],
  ).join('\n') || undefined;
}

function unwrappedPrompt(text: string): string {
  const open = '<user_message>';
  const close = '</user_message>';
  const from = text.indexOf(open);
  const to = text.lastIndexOf(close);
  return from >= 0 && to >= from + open.length ? text.slice(from + open.length, to).replace(/^\r?\n|\r?\n$/g, '') : text;
}

function isCurrentTraceSnapshot(fd: number, { end, from, bytes }: TraceSnapshot): boolean {
  if (!bytes) return false;
  try {
    // Timestamp resolution can hide a rewrite. Compare the exact bounded
    // window we parsed, allowing later bytes to be appended beyond it.
    const chunk = Buffer.allocUnsafe(Math.min(bytes.length, 64 * 1024));
    for (let read = 0; read < bytes.length;) {
      const count = readSync(fd, chunk, 0, Math.min(chunk.length, bytes.length - read), from + read);
      if (!count || !chunk.subarray(0, count).equals(bytes.subarray(read, read + count))) return false;
      read += count;
    }
    const current = lstatSync(end.path);
    return current.isFile() && current.nlink === 1 && current.dev === end.dev && current.ino === end.ino
      && fstatSync(fd).size >= end.offset;
  } catch {
    return false;
  }
}

export function readTranscriptArtifacts(
  kind: string, fd: number, snapshot: TraceSnapshot, previous: ArtifactCursor | undefined, turnId: string,
  dispatch?: { text: string; truncated: boolean },
): TranscriptArtifacts {
  const { end, from, bytes } = snapshot;
  const { path } = end;
  const continuing = continuesTranscript(previous, end);
  const start = continuing ? previous.revisitFrom ?? previous.offset : 0;
  const cursor: ArtifactCursor = { path, dev: end.dev, ino: end.ino, offset: start };
  const result: TranscriptArtifacts = { cursor, tools: [], truncated: false, omittedTools: 0 };
  if (kind !== 'claude' && kind !== 'codex') return result;
  if (!bytes) return { ...result, truncated: true, boundaryChanged: true };

  // An over-budget backlog is a gap, not evidence for the next settlement.
  // Read only its tail and advance to the observed end of the batch.
  let skip = from !== start || (continuing && from === previous.offset && previous.skipLine === true);
  result.truncated = skip;
  const calls = new Map<string, NativeCall>();
  const seenCalls = new Set<string>();
  const assigned = new Set(continuing ? previous.assigned : undefined);
  const oldEnd = continuing ? previous.offset : 0;
  const groups: NativeTurn[] = [];
  let current: NativeTurn | undefined;
  let mirror: { text: string; id?: string; dialects: Set<string> } | undefined;
  let lineStart = from;
  const expected = dispatch && !dispatch.truncated ? unwrappedPrompt(dispatch.text) : undefined;
  function nextTurn(origin: number, prompt?: NativePrompt): NativeTurn {
    const group: NativeTurn = { from: origin, prompt, calls: [], omitted: 0 };
    groups.push(group);
    if (groups.length > maxBufferedTurns) {
      const discarded = groups.shift()!;
      for (const call of discarded.calls) calls.delete(call.callId);
      result.truncated = true;
    }
    return group;
  }
  const notePrompt = (raw: unknown, id: unknown, dialect: string): void => {
    const text = textBlocks(raw);
    if (!text || (dialect === 'response' && isSyntheticRolloutPreamble(text.trimStart()))) return;
    const prompt = { text: unwrappedPrompt(text), id: typeof id === 'string' ? id : undefined };
    if (kind === 'codex' && mirror && !mirror.dialects.has(dialect) && mirror.text === prompt.text
      && (!mirror.id || !prompt.id || mirror.id === prompt.id)) {
      mirror.dialects.add(dialect);
      if (current?.prompt && prompt.id) current.prompt.id = prompt.id;
      return;
    }
    mirror = { text: prompt.text, id: prompt.id, dialects: new Set([dialect]) };
    current = nextTurn(lineStart, prompt);
  };
  const noteCall = (id: unknown, name: unknown, input: unknown): void => {
    if (typeof id !== 'string' || !id || typeof name !== 'string' || !name || seenCalls.has(id)) return;
    mirror = undefined;
    current ??= nextTurn(lineStart);
    seenCalls.add(id);
    if (current.calls.length === maxTraceTools) { current.omitted++; return; }
    const call: NativeCall = { callId: id, toolName: name, input, status: 'pending' };
    calls.set(id, call);
    current.calls.push(call);
  };
  const noteOutput = (id: unknown, output: unknown, failed: boolean): void => {
    const call = typeof id === 'string' ? calls.get(id) : undefined;
    if (!call) return;
    call.output = output;
    call.status = failed ? 'error' : 'ok';
  };
  const consume = (line: Buffer): void => {
    if (!line.length) return;
    let row;
    try { row = JSON.parse(line.toString('utf8')); } catch { result.truncated = true; return; }
    if (kind === 'claude') {
      if (row?.isSidechain || row?.isMeta) return;
      const content = row?.message?.content;
      if (row?.type === 'user') notePrompt(content, row.turnId ?? row.uuid, 'claude');
      if (!Array.isArray(content)) return;
      for (const block of content) {
        if (row.type === 'assistant' && block?.type === 'tool_use') noteCall(block.id, block.name, block.input);
        if (row.type === 'user' && block?.type === 'tool_result') noteOutput(block.tool_use_id, block.content, block.is_error === true);
      }
    } else {
      const item = row?.payload;
      if (row?.type === 'event_msg' && item?.type === 'user_message') notePrompt(item.message, item.turn_id, 'event');
      if (row?.type === 'event_msg' && item?.type === 'item_completed' && item.item?.type === 'UserMessage') {
        notePrompt(item.item.content, item.turn_id, 'item');
      }
      if (row?.type !== 'response_item') return;
      if (item?.type === 'message' && item.role === 'user') notePrompt(item.content, item.turn_id, 'response');
      if (item?.type === 'function_call' || item?.type === 'custom_tool_call') noteCall(item.call_id, item.name, item.arguments ?? item.input);
      if (item?.type === 'function_call_output' || item?.type === 'custom_tool_call_output') {
        const code = typeof item.output === 'string'
          ? /(?:process\s{1,16})?exit(?:ed)?(?:\s{1,16}with)?(?:\s{1,16}code)?[\s:=]{0,4}(-?\d{1,12})/i.exec(item.output)?.[1]
          : undefined;
        noteOutput(item.call_id, item.output, item.is_error === true || code !== undefined && Number(code) !== 0);
      }
    }
  };

  for (let pos = 0; pos < bytes.length;) {
    const newline = bytes.indexOf(10, pos);
    const boundary = newline === -1 ? bytes.length : newline;
    if (boundary - pos > lineBytes) skip = result.truncated = true;
    if (newline === -1) break;
    lineStart = cursor.offset;
    if (!skip) consume(bytes.subarray(pos, newline));
    skip = false;
    pos = newline + 1;
    cursor.offset = from + pos;
  }
  if (skip) { cursor.offset = end.offset; cursor.skipLine = true; }
  // The path may have changed or the same file may have been rewritten.
  // Recheck before assigning any records from this window.
  if (!isCurrentTraceSnapshot(fd, snapshot)) return { ...result, truncated: true, boundaryChanged: true };
  const available = groups.filter(group => !assigned.has(group.from));
  const byId = available.filter(group => group.prompt?.id === turnId);
  const byText = expected === undefined ? [] : available.filter(group => group.prompt?.text === expected);
  // A single visible group can recover a transcript-only or truncated
  // dispatch. Respect a complete dispatch whose prompt contradicts it.
  const sole = available.length === 1 ? available[0] : undefined;
  const promptConflict = expected !== undefined && sole?.prompt !== undefined && sole.prompt.text !== expected;
  const selected = byId.length === 1 ? byId[0] : byText.length === 1 ? byText[0]
    : sole && !promptConflict ? sole : undefined;
  if (selected) {
    assigned.add(selected.from);
    result.prompt = selected.prompt?.text;
    result.tools = selected.calls;
    result.omittedTools = selected.omitted;
    result.truncated ||= selected.omitted > 0;
  } else if (promptConflict || available.some(group => group.calls.length > 0)) {
    result.truncated = true;
  }

  const unresolved = available.find(group => group !== selected);
  if (unresolved) {
    cursor.revisitFrom = unresolved.from;
    cursor.assigned = [...assigned].filter(offset => offset >= unresolved.from && offset < cursor.offset).slice(-maxBufferedTurns);
  }
  // Reprocessing an old partial line does not move the checkpoint backwards.
  if (cursor.offset < oldEnd && cursor.revisitFrom === undefined) cursor.offset = oldEnd;
  return result;
}
