// Claude Code `/advisor` result for the live-card Advisor note.
//
// Claude Code records a local command as two user lines in the session
// transcript: `<command-name>/advisor</command-name>…` and then its output in
// `<local-command-stdout>`. The interactive picker (`/advisor` with no args)
// writes the same output line, so the note follows the output, not the args.
// The note only reflects a result recorded in this conversation: a session
// that starts with the advisor already on (Claude Code saves the pick as the
// default for new sessions) has nothing to show until /advisor runs in it, and
// a fresh read looks back at most CLAUDE_ADVISOR_LOOKBACK_BYTES.
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { scanJsonlFromOffset } from './jsonl-cursor.js';

export type ClaudeAdvisorNote =
  | { kind: 'on'; name: string }
  | { kind: 'text'; text: string };

export interface ClaudeAdvisorReceipt {
  /** null ⇒ the last result turned the advisor off. */
  note: ClaudeAdvisorNote | null;
  /** Transcript uuid of the output line (falls back to its timestamp). */
  key: string;
  atMs: number;
}

const ADVISOR_COMMAND = '<command-name>/advisor</command-name>';
const COMMAND_TAG = '<command-name>';
const OUTPUT_TAG = '<local-command-std';
const OUTPUT_RE = /^<local-command-(stdout|stderr)>([\s\S]*)<\/local-command-\1>\s*$/;
const NOTE_TEXT_MAX = 200;
const SET_RE = /^Advisor set to (.+?)(?: \(this session only\)| for this session\b.*)?$/;
const STATUS_RE = /^Advisor: (.+)$/;

/** One `/advisor` output → note. `undefined` = not a result this note tracks
 *  (left alone); `null` = advisor off. 「On」 only for a bare `Advisor set to X`:
 *  the CLI appends lines when it saved the pick but will not use it yet (main
 *  model unsupported, advisor less capable, conversation keeps the old one), and
 *  then its own words are shown instead. */
export function classifyClaudeAdvisorOutput(raw: string, stream: 'stdout' | 'stderr' = 'stdout'): ClaudeAdvisorNote | null | undefined {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n').map(line => line.trim()).filter(Boolean);
  if (lines.length === 0) return undefined;
  if (stream === 'stdout') {
    const [first, ...rest] = lines as [string, ...string[]];
    if (rest.length === 0) {
      const set = SET_RE.exec(first);
      if (set) return { kind: 'on', name: set[1]!.trim() };
      if (/^Advisor disabled\b/.test(first)) return null;
    }
    // The current setting, alone or followed by the usage line.
    const status = rest.every(line => line.startsWith('Usage: /advisor')) && rest.length <= 1 ? STATUS_RE.exec(first) : null;
    if (status) return status[1]!.trim().toLowerCase() === 'off' ? null : { kind: 'on', name: status[1]!.trim() };
  }
  if (!/advisor/i.test(lines.join(' '))) return undefined;
  const text = lines.join(' ');
  return { kind: 'text', text: text.length > NOTE_TEXT_MAX ? `${text.slice(0, NOTE_TEXT_MAX - 1)}…` : text };
}

/** A fresh read (first read, a replaced or cut-back file, or a reader too far
 *  behind) starts at the end of the transcript and goes back at most this far,
 *  newest line first, stopping at the latest result. */
export const CLAUDE_ADVISOR_LOOKBACK_BYTES = 64 * 1024 * 1024;
/** Later reads take only the bytes appended since. A reader more than this far
 *  behind reads afresh from the end instead: catching up costs time in
 *  proportion to the bytes behind, a fresh read is bounded by the lookback and
 *  stops at the latest result. */
export const CLAUDE_ADVISOR_STEP_BYTES = 8 * 1024 * 1024;
/** Read size of the newest-first scan. A longer line is skipped: the command
 *  and its output are short lines. */
export const CLAUDE_ADVISOR_READ_BYTES = 1024 * 1024;
/** Both tags contain it: one native search finds every line worth parsing. */
const MARK = Buffer.from('command-');
const CACHE_MAX = 256;

interface ScanState {
  dev: number;
  ino: number;
  /** Where the next read resumes: just past the last complete line read. */
  offset: number;
  /** The last command seen was `/advisor` and its output is not in yet. */
  pending: boolean;
  latest?: ClaudeAdvisorReceipt;
}
const scans = new Map<string, ScanState>();

interface CommandOutput { stream: 'stdout' | 'stderr'; body: string; key: string; atMs: number }
type Entry = { kind: 'command'; advisor: boolean } | { kind: 'output'; output: CommandOutput };

function userRecordText(line: string, nativeSessionId: string): { text: string; key: string; atMs: number } | undefined {
  let record: any;
  try { record = JSON.parse(line); } catch { return undefined; }
  if (record?.type !== 'user' || record.sessionId !== nativeSessionId || record.isSidechain === true) return undefined;
  const rawContent = record.message?.content;
  // Claude Code records local-command lines as a plain string today; also accept
  // the content-block array shape by concatenating its text blocks, so a future
  // CLI representation does not silently drop the Advisor note.
  const text = typeof rawContent === 'string'
    ? rawContent
    : Array.isArray(rawContent)
      ? rawContent.map((block: any) => (block && typeof block.text === 'string' ? block.text : '')).join('\n')
      : undefined;
  if (typeof text !== 'string') return undefined;
  const atMs = Date.parse(record.timestamp);
  return { text, key: typeof record.uuid === 'string' ? record.uuid : String(record.timestamp), atMs: Number.isFinite(atMs) ? atMs : 0 };
}

/** A local command line (`/advisor` or another), or a local command's output
 *  line, of this conversation; undefined for anything else. */
function entryOf(line: string, nativeSessionId: string): Entry | undefined {
  if (line.includes(COMMAND_TAG)) {
    const record = userRecordText(line, nativeSessionId);
    return record?.text.includes(COMMAND_TAG) ? { kind: 'command', advisor: record.text.startsWith(ADVISOR_COMMAND) } : undefined;
  }
  if (!line.includes(OUTPUT_TAG)) return undefined;
  const record = userRecordText(line, nativeSessionId);
  const output = record && OUTPUT_RE.exec(record.text);
  return record && output
    ? { kind: 'output', output: { stream: output[1] as 'stdout' | 'stderr', body: output[2]!, key: record.key, atMs: record.atMs } }
    : undefined;
}

function receiptOf(output: CommandOutput): ClaudeAdvisorReceipt | undefined {
  const note = classifyClaudeAdvisorOutput(output.body, output.stream);
  return note === undefined ? undefined : { note, key: output.key, atMs: output.atMs };
}

/**
 * Newest-first over the complete lines holding MARK, from the end of the file
 * back to the lookback limit, one read size at a time; `onLine` returns true to
 * stop. Returns where a forward read resumes: just past the last newline (a
 * partial last line longer than a read is left behind, like any line longer
 * than a read).
 */
function scanBackward(fd: number, size: number, onLine: (line: Buffer) => boolean | void): number {
  if (size === 0) return 0;
  const floor = Math.max(0, size - CLAUDE_ADVISOR_LOOKBACK_BYTES);
  const buf = Buffer.allocUnsafe(Math.min(CLAUDE_ADVISOR_READ_BYTES, size));
  const read = (start: number, end: number): Buffer => {
    if (readSync(fd, buf, 0, end - start, start) !== end - start) throw new Error('transcript shrank while reading');
    return buf.subarray(0, end - start);
  };
  /** Just past the last newline below `end`, or -1 when there is none above the floor. */
  const lineEndBelow = (end: number): number => {
    while (end > floor) {
      const start = Math.max(floor, end - CLAUDE_ADVISOR_READ_BYTES);
      const newline = read(start, end).lastIndexOf(0x0a);
      if (newline >= 0) return start + newline + 1;
      end = start;
    }
    return -1;
  };
  const tailStart = Math.max(0, size - CLAUDE_ADVISOR_READ_BYTES);
  const tailNewline = read(tailStart, size).lastIndexOf(0x0a);
  const resume = tailNewline >= 0 ? tailStart + tailNewline + 1 : tailStart === 0 ? 0 : size;
  let end = tailNewline >= 0 ? resume : lineEndBelow(tailStart);
  // `end` is always just past a newline: the block's last line is complete.
  while (end > floor) {
    const start = Math.max(floor, end - CLAUDE_ADVISOR_READ_BYTES);
    const block = read(start, end);
    // Lines that start inside the block begin after its first newline, unless
    // the block starts the file.
    let first = 0;
    if (start > 0) {
      const newline = block.indexOf(0x0a);
      if (newline === block.length - 1) {
        // The line ending at `end` began below this block: past the lookback
        // limit, or longer than a read.
        if (start === floor) break;
        end = lineEndBelow(start);
        continue;
      }
      first = newline + 1;
    }
    for (let pos = block.length; pos > first;) {
      const hit = block.lastIndexOf(MARK, pos - 1);
      if (hit < first) break;
      const lineStart = block.lastIndexOf(0x0a, hit) + 1;
      if (onLine(block.subarray(lineStart, block.indexOf(0x0a, hit))) === true) return resume;
      pos = lineStart;
    }
    // At a non-zero floor the leading fragment is cut short: it is dropped.
    if (start === floor) break;
    end = start + first;
  }
  return resume;
}

/** A fresh state from the end of the file: the latest result within the
 *  lookback, and whether the last command is an `/advisor` still waiting for
 *  its output. Undefined when the file cannot be read. */
function readFromEnd(path: string, nativeSessionId: string): ScanState | undefined {
  let fd: number | undefined;
  try {
    // O_NONBLOCK: a path swapped for a FIFO must not hang the daemon.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) return undefined;
    const state: ScanState = { dev: st.dev, ino: st.ino, offset: 0, pending: false };
    let newestCommand = true;
    // The earliest output after the line being looked at, with no command in
    // between: the output a command there would be paired with.
    let after: CommandOutput | undefined;
    state.offset = scanBackward(fd, st.size, line => {
      const entry = entryOf(line.toString('utf8'), nativeSessionId);
      if (!entry) return;
      if (entry.kind === 'output') { after = entry.output; return; }
      if (newestCommand) {
        newestCommand = false;
        state.pending = entry.advisor && !after;
      }
      const output = entry.advisor ? after : undefined;
      after = undefined;
      state.latest = output && receiptOf(output);
      return state.latest !== undefined;
    });
    return state;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** One line read forward: a command starts or breaks a pair, the next output
 *  after `/advisor` is its result. */
function readForward(state: ScanState, line: string, nativeSessionId: string): void {
  if (!line.includes(COMMAND_TAG) && !(state.pending && line.includes(OUTPUT_TAG))) return;
  const entry = entryOf(line, nativeSessionId);
  if (!entry) return;
  if (entry.kind === 'command') { state.pending = entry.advisor; return; }
  if (!state.pending) return;
  state.pending = false;
  state.latest = receiptOf(entry.output) ?? state.latest;
}

/** Latest `/advisor` result recorded in this conversation's transcript. Any
 *  other slash command between an `/advisor` line and an output line breaks the
 *  pair, so one command's output is never read as another's; output the note
 *  does not track leaves the previous result in place. */
export function readLatestClaudeAdvisorReceipt(path: string, nativeSessionId: string): ClaudeAdvisorReceipt | undefined {
  let st;
  try { st = statSync(path); } catch { scans.delete(path); return undefined; }
  if (!st.isFile()) { scans.delete(path); return undefined; }
  let state = scans.get(path);
  if (!state || state.dev !== st.dev || state.ino !== st.ino || st.size < state.offset
    || st.size - state.offset > CLAUDE_ADVISOR_STEP_BYTES) {
    state = readFromEnd(path, nativeSessionId);
    if (!state) { scans.delete(path); return undefined; }
  } else if (st.size > state.offset) {
    const scanning = state;
    const cursor = scanJsonlFromOffset(path, scanning.offset, {
      endOffset: st.size,
      onLine: line => readForward(scanning, line, nativeSessionId),
    });
    // A short unfinished last line is left for the next read.
    if (cursor) scanning.offset = cursor.newOffset;
  }
  scans.delete(path);
  scans.set(path, state);
  if (scans.size > CACHE_MAX) scans.delete(scans.keys().next().value!);
  return state.latest;
}

/** Test isolation. */
export function resetClaudeAdvisorReceiptCache(): void {
  scans.clear();
}
