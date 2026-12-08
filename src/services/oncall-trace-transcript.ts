import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { ResolvedTranscriptPath } from './transcript-resolver.js';

const scanBytes = 16 * 1024 * 1024;
const lineBytes = 4 * 1024 * 1024;
const maxBufferedTurns = 32;
export const maxTraceTools = 100;
const noFollow = constants.O_NOFOLLOW | constants.O_NONBLOCK;

export type ArtifactCursor = {
  path: string; dev: number; ino: number; offset: number; skipLine?: boolean;
  // When more than one native turn appeared between settlements, retain only
  // offsets. Revisit the unresolved turns without republishing assigned ones.
  revisitFrom?: number;
  assigned?: number[];
  /** Snapshot timestamps (ms, fractional) used to detect same-inode rewrites during a scan. */
  mtimeMs?: number; ctimeMs?: number;
  /** Content fingerprint of the snapshot, used to detect in-place rewrites regardless of timestamp resolution. */
  contentSha256?: string;
};
type NativeCall = { callId: string; toolName: string; input: unknown; output?: unknown; status: 'ok' | 'error' | 'pending' };
type NativePrompt = { id?: string; text: string };
type NativeTurn = { from: number; prompt?: NativePrompt; calls: NativeCall[]; truncated?: boolean };
export type TranscriptArtifacts = {
  cursor: ArtifactCursor;
  prompt?: string;
  tools: NativeCall[];
  truncated: boolean;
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

/** SHA-256 over up to `length` bytes of an open fd via positional reads (does not move the fd offset). */
function hashFdRange(fd: number, start: number, length: number): string {
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(64 * 1024);
  let pos = start;
  let remaining = length;
  while (remaining > 0) {
    const want = Math.min(buf.length, remaining);
    const n = readSync(fd, buf, 0, want, pos);
    if (!n) break;
    hash.update(buf.subarray(0, n));
    pos += n;
    remaining -= n;
  }
  return hash.digest('hex');
}

export function traceTranscriptEnd(path: string, fd: number): ArtifactCursor {
  const stat = fstatSync(fd);
  const { dev, ino, size: offset, mtimeMs, ctimeMs } = stat;
  const previous = Buffer.allocUnsafe(1);
  const skipLine = offset > 0 && readSync(fd, previous, 0, 1, offset - 1) === 1 && previous[0] !== 10;
  const contentSha256 = hashFdRange(fd, 0, offset);
  return { path, dev, ino, offset, mtimeMs, ctimeMs, contentSha256, ...(skipLine ? { skipLine: true } : {}) };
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

// Line-anchored Codex startup preamble markers; same canonical set as
// SYNTHETIC_PREAMBLE_PATTERNS in resumable-session-discovery.ts (verified
// against real rollouts). Anchoring at line start avoids rejecting real prompts
// that merely mention these tags in prose.
const SYNTHETIC_CODEX_PREAMBLE = [
  /^<environment_context\b/,
  /^<recommended_plugins\b/,
  /^<permissions\b/,
  /^# AGENTS\.md instructions\b/,
];
function isSyntheticCodexPreamble(text: string): boolean {
  return SYNTHETIC_CODEX_PREAMBLE.some(re => re.test(text.trimStart()));
}

function isCurrentTraceSnapshot(fd: number, end: ArtifactCursor): boolean {
  try {
    const current = lstatSync(end.path);
    if (!current.isFile() || current.nlink !== 1 || current.dev !== end.dev || current.ino !== end.ino) return false;
    if (fstatSync(fd).size < end.offset) return false;
    // A same-inode truncate+rewrite padded to the same/larger size keeps
    // dev/ino/nlink and the size floor; mtime/ctime change detects the write.
    if (end.mtimeMs !== undefined && current.mtimeMs !== end.mtimeMs) return false;
    if (end.ctimeMs !== undefined && current.ctimeMs !== end.ctimeMs) return false;
    // Filesystem timestamp resolution may be too coarse for a rapid rewrite;
    // the content fingerprint is the authoritative same-inode change signal.
    if (end.contentSha256 !== undefined && hashFdRange(fd, 0, end.offset) !== end.contentSha256) return false;
    return true;
  } catch {
    return false;
  }
}

export function readTranscriptArtifacts(
  kind: string, fd: number, end: ArtifactCursor, previous: ArtifactCursor | undefined, turnId: string,
  dispatch?: { text: string; truncated: boolean },
): TranscriptArtifacts {
  const { path } = end;
  const continuing = previous?.path === path && previous.dev === end.dev && previous.ino === end.ino
    && previous.offset <= end.offset;
  const start = continuing ? previous.revisitFrom ?? previous.offset : 0;
  const cursor: ArtifactCursor = { path, dev: end.dev, ino: end.ino, offset: start };
  const result: TranscriptArtifacts = { cursor, tools: [], truncated: false };
  if (kind !== 'claude' && kind !== 'codex') return result;

  // An over-budget backlog is a gap, not evidence for the next settlement.
  // Read only its tail and advance to the observed end of the batch.
  const from = Math.max(start, end.offset - scanBytes);
  let skip = from !== start || (continuing && from === previous.offset && previous.skipLine === true);
  result.truncated = skip;
  const calls = new Map<string, NativeCall>();
  const assigned = new Set(continuing ? previous.assigned : undefined);
  const oldEnd = continuing ? previous.offset : 0;
  const groups: NativeTurn[] = [];
  let current: NativeTurn | undefined;
  let mirror: { text: string; id?: string; dialects: Set<string> } | undefined;
  let lineStart = from;
  const expected = dispatch && !dispatch.truncated ? unwrappedPrompt(dispatch.text) : undefined;
  function nextTurn(origin: number, prompt?: NativePrompt): NativeTurn {
    const group: NativeTurn = { from: origin, prompt, calls: [] };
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
    if (!text) return;
    const prompt = { text: unwrappedPrompt(text), id: typeof id === 'string' ? id : undefined };
    // The Codex startup preamble is a synthetic user-role item, not a real
    // prompt; skipping it keeps transcript-only recovery (dispatch unavailable
    // after a restart) to a single real turn group.
    if (kind === 'codex' && isSyntheticCodexPreamble(prompt.text)) return;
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
    if (typeof id !== 'string' || !id || typeof name !== 'string' || !name || calls.has(id)) return;
    mirror = undefined;
    current ??= nextTurn(lineStart);
    if (current.calls.length === maxTraceTools) { current.truncated = true; return; }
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

  const chunk = Buffer.allocUnsafe(64 * 1024);
  let pieces: Buffer[] = [];
  let size = 0;
  let pos = from;
  while (pos < end.offset) {
    const bytes = readSync(fd, chunk, 0, Math.min(chunk.length, end.offset - pos), pos);
    if (!bytes) { result.truncated = true; break; }
    const batch = chunk.subarray(0, bytes);
    let i = 0;
    while (i < bytes) {
      const newline = batch.indexOf(10, i);
      const boundary = newline === -1 ? bytes : newline;
      size += boundary - i;
      if (size > lineBytes) { skip = result.truncated = true; pieces = []; }
      if (newline !== -1) {
        lineStart = cursor.offset;
        if (!skip) consume(pieces.length ? Buffer.concat([...pieces, batch.subarray(i, boundary)], size) : batch.subarray(i, boundary));
        skip = false;
        pieces = [];
        size = 0;
        cursor.offset = pos + newline + 1;
      } else if (!skip) {
        pieces.push(Buffer.from(batch.subarray(i, boundary)));
      }
      i = boundary + 1;
    }
    pos += bytes;
  }
  if (skip) { cursor.offset = pos; cursor.skipLine = true; }
  // The validated descriptor may now belong to an old path generation.
  // Recheck before assigning any records from this window.
  if (!isCurrentTraceSnapshot(fd, end)) return { ...result, truncated: true, boundaryChanged: true };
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
    result.truncated ||= selected.truncated === true;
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
