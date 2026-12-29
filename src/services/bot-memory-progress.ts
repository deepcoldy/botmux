import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { readBoundedFileSync } from '../utils/bounded-file.js';
import { maxEventBytes } from './oncall-trace-events.js';

/** Return false only when the saved record is intact and no later turn exists.
 * Undefined forces the caller to use the full, verified reader. */
export function hasNewMemoryTurn(
  path: string,
  cursor: MemoryTurnCursor | null | undefined,
  read: typeof readSync = readSync,
): boolean | undefined {
  if (!cursor?.endOffset || !cursor.recordHash) return undefined;
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); }
  catch { return undefined; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < cursor.endOffset) return undefined;
    let anchorSize = Math.min(256, cursor.endOffset);
    let line: Buffer | undefined;
    while (anchorSize > 0) {
      const start = cursor.endOffset - anchorSize;
      const anchor = Buffer.alloc(anchorSize);
      if (read(fd, anchor, 0, anchor.length, start) !== anchor.length || anchor.at(-1) !== 10) return undefined;
      const newline = anchor.lastIndexOf(10, anchor.length - 2);
      if (newline >= 0 || start === 0) { line = anchor.subarray(newline + 1, anchor.length - 1); break; }
      if (anchorSize >= maxEventBytes) return undefined;
      anchorSize = Math.min(cursor.endOffset, maxEventBytes, anchorSize * 2);
    }
    if (!line || createHash('sha256').update(line).digest('hex') !== cursor.recordHash) return undefined;
    if (stat.size === cursor.endOffset) return false;
    let position = cursor.endOffset;
    let pending = Buffer.alloc(0);
    while (position < stat.size) {
      const chunk = Buffer.alloc(Math.min(maxEventBytes, stat.size - position));
      const bytes = read(fd, chunk, 0, chunk.length, position);
      if (bytes <= 0) return undefined;
      position += bytes;
      pending = Buffer.concat([pending, chunk.subarray(0, bytes)]);
      let newlineAt: number;
      while ((newlineAt = pending.indexOf(10)) >= 0) {
        if (newlineAt >= maxEventBytes) return undefined;
        const lineText = pending.subarray(0, newlineAt).toString('utf8');
        pending = pending.subarray(newlineAt + 1);
        if (!lineText.trim()) continue;
        let event: unknown;
        try { event = JSON.parse(lineText); } catch { return undefined; }
        if (!isObject(event)) return undefined;
        if (event.type === 'turn' || event.type === 'turn_redacted') return true;
      }
      if (pending.length >= maxEventBytes) return undefined;
    }
    return pending.length === 0 ? false : undefined;
  } catch { return undefined; }
  finally { closeSync(fd); }
}

/** A position in the event stream. No message text is stored in the cursor. */
export interface MemoryTurnCursor {
  at: string;
  endOffset?: number;
  recordHash?: string;
}

export interface MemoryTurnMessage {
  role: 'user' | 'assistant';
  senderOpenId?: string;
  text: string;
  truncated?: boolean;
}

export interface MemoryTraceTurn {
  turnId: string;
  dispatchAttempt?: number;
  cursor: MemoryTurnCursor;
  messages: MemoryTurnMessage[];
  records: Array<{ cursor: MemoryTurnCursor; messages: MemoryTurnMessage[] }>;
}

export interface MemoryTraceTurns {
  turns: MemoryTraceTurn[];
  complete: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function turnKey(turnId: string, attempt: number | undefined): string {
  return JSON.stringify([turnId, attempt ?? null]);
}

/** Preserve stream order; only adjacent records of the same receipt form a unit. */
export function parseMemoryTraceTurns(jsonl: string): MemoryTraceTurns {
  const turns: MemoryTraceTurn[] = [];
  const previousMessages = new Map<number, string>();
  let previousThrough: number | undefined;
  let maxRecordedThrough = 0;
  // Preserve overwritten values for a later replay across a checkpoint. Most
  // positions never change, so only allocate a set when values differ twice.
  let checkpointThrough = 0;
  let checkpointObserved = false;
  const checkpointMessages = new Map<number, string | Set<string>>();
  let replayUntil: number | undefined;
  let markedReplayWindow = false;
  let replayMessages: Map<number, string> | undefined;
  let replayCheckpoint = false;
  let previousKey: string | undefined;
  let offset = 0;
  let complete = jsonl.length === 0 || jsonl.endsWith('\n');
  for (const line of jsonl.split('\n')) {
    if (!line) { offset += 1; continue; }
    const endOffset = offset + Buffer.byteLength(line, 'utf8') + 1;
    offset = endOffset;
    let event: unknown;
    try { event = JSON.parse(line); } catch { complete = false; previousKey = undefined; continue; }
    if (!isObject(event)) { complete = false; previousKey = undefined; continue; }
    if (event.type !== 'turn' && event.type !== 'turn_redacted') { previousKey = undefined; continue; }
    if (typeof event.turnId !== 'string' || !event.turnId || typeof event.at !== 'string'
      || !Number.isFinite(Date.parse(event.at))
      || (event.dispatchAttempt !== undefined && typeof event.dispatchAttempt !== 'number')) {
      complete = false;
      previousKey = undefined;
      continue;
    }
    const attempt = event.dispatchAttempt as number | undefined;
    const key = turnKey(event.turnId, attempt);
    const cursor = { at: event.at, endOffset, recordHash: createHash('sha256').update(line).digest('hex') };
    const record: { cursor: MemoryTurnCursor; messages: MemoryTurnMessage[] } = { cursor, messages: [] };
    let turn = previousKey === key ? turns.at(-1) : undefined;
    if (!turn) {
      turn = { turnId: event.turnId, ...(attempt !== undefined ? { dispatchAttempt: attempt } : {}), cursor, messages: [], records: [] };
      turns.push(turn);
    } else {
      turn.cursor = cursor;
    }
    previousKey = key;
    turn.records.push(record);
    if (event.type === 'turn_redacted') continue;
    const delta = isObject(event.conversationDelta) ? event.conversationDelta : undefined;
    const rawMessages = Array.isArray(delta?.messages) ? delta.messages : [];
    const messages = rawMessages.filter(isObject);
    const users = messages.filter((message) => message.role === 'user');
    const indexes = new Set(users.map((message) => message.turnIndex));
    const senderKnown = users.length > 0 && indexes.size === 1
      && users.every((message) => Number.isSafeInteger(message.turnIndex)
        && (!isObject(message.source) || (message.source.senderType !== 'bot' && message.source.isBotSender !== true)))
      && typeof event.senderOpenId === 'string';
    // The writer advances these offsets once per encoded projection message.
    // Preserve the raw array indexes, including any unrecognized entries.
    const from = delta?.status === 'ok' && Number.isSafeInteger(delta.fromOffset)
      && Number(delta.fromOffset) >= 0 && Number.isSafeInteger(delta.throughOffset)
      && delta.throughOffset === Number(delta.fromOffset) + rawMessages.length
      ? Number(delta.fromOffset) : undefined;
    const checkpoint = from !== undefined && rawMessages.length === 0 && delta?.partial !== true
      && Number.isSafeInteger(delta?.replayThrough) && delta!.replayThrough === from;
    const markedReplay = from === 0 && delta?.partial !== true && Number.isSafeInteger(delta?.replayThrough)
      && Number(delta!.replayThrough) >= Number(delta!.throughOffset);
    if (checkpoint) {
      checkpointThrough = Math.max(checkpointThrough, maxRecordedThrough);
      checkpointObserved = true;
      replayUntil = undefined;
      replayMessages = undefined;
      markedReplayWindow = false;
      replayCheckpoint = false;
      maxRecordedThrough = from;
    } else if (markedReplay) {
      replayUntil = Number(delta!.replayThrough);
      markedReplayWindow = true;
      replayMessages = new Map(previousMessages);
      replayCheckpoint = checkpointObserved;
    } else if (from !== undefined && previousThrough !== undefined && from < previousThrough) {
      // A partial reset supersedes a marked window, but may still replay any
      // older recorded position beyond the last completed chunk.
      replayUntil = delta?.partial === true && markedReplayWindow
        ? Math.max(maxRecordedThrough, checkpointThrough) : Math.max(replayUntil ?? 0, previousThrough, checkpointThrough);
      markedReplayWindow = false;
      replayMessages = new Map(previousMessages);
      replayCheckpoint = checkpointObserved;
    }
    for (const [messageIndex, message] of rawMessages.entries()) {
      if (!isObject(message)) continue;
      if (!['user', 'assistant', 'agent', 'a2a_agent'].includes(String(message.role)) || typeof message.text !== 'string') continue;
      const messageKey = JSON.stringify([message.role, message.text]);
      const position = from === undefined ? undefined : from + messageIndex;
      const earlier = position === undefined ? undefined : checkpointMessages.get(position);
      const replayed = position !== undefined && replayUntil !== undefined && position < replayUntil
        && (replayMessages?.get(position) === messageKey || replayCheckpoint
          && (typeof earlier === 'string' ? earlier === messageKey : earlier?.has(messageKey)));
      if (!replayed) {
        record.messages.push({
          role: message.role === 'assistant' || message.role === 'agent' ? 'assistant' : 'user',
          ...(senderKnown && message.role === 'user' ? { senderOpenId: event.senderOpenId as string } : {}),
          text: message.text,
          ...(message.truncated === true ? { truncated: true } : {}),
        });
      }
      if (position !== undefined) {
        const previous = previousMessages.get(position);
        if (previous !== undefined && previous !== messageKey) {
          if (earlier === undefined) checkpointMessages.set(position, previous);
          else if (typeof earlier === 'string' && earlier !== previous) checkpointMessages.set(position, new Set([earlier, previous]));
          else if (earlier instanceof Set) earlier.add(previous);
        }
        previousMessages.set(position, messageKey);
      }
    }
    turn.messages.push(...record.messages);
    if (from !== undefined) {
      previousThrough = Number(delta!.throughOffset);
      maxRecordedThrough = Math.max(maxRecordedThrough, previousThrough);
    }
    if (replayUntil !== undefined && previousThrough !== undefined && previousThrough >= replayUntil) {
      replayUntil = undefined; replayMessages = undefined; markedReplayWindow = false; replayCheckpoint = false;
    }
  }
  return { turns, complete };
}

export interface LegacyMemoryBoundary {
  cursor: MemoryTurnCursor | null;
  reason?: 'retention_boundary' | 'incomplete_events' | 'turn_count_mismatch' | 'legacy_count_out_of_range';
  skippedTurns: number;
}

/** Caller must persist the result before inspecting later snapshots of this session. */
export function migrateLegacyMemoryBoundary(input: {
  trace: MemoryTraceTurns;
  turnCount: number;
  retentionBoundary?: boolean;
  legacyCounts: readonly number[];
  snapshotOnly: boolean;
  now: string;
}): LegacyMemoryBoundary {
  const { trace } = input;
  const snapshot = (): MemoryTurnCursor => trace.turns.at(-1)?.cursor ?? { at: input.now };
  const totalTurns = new Set(trace.turns.map((turn) => turnKey(turn.turnId, turn.dispatchAttempt))).size;
  if (input.snapshotOnly) return { cursor: snapshot(), skippedTurns: totalTurns };
  const count = Math.max(0, ...input.legacyCounts);
  const seen = new Set<string>();
  let boundary: MemoryTurnCursor | null = null;
  for (const turn of trace.turns) {
    const key = turnKey(turn.turnId, turn.dispatchAttempt);
    if (!seen.has(key)) {
      seen.add(key);
      if (seen.size === count) boundary = turn.cursor;
    }
  }
  const reason = input.retentionBoundary ? 'retention_boundary'
    : !trace.complete ? 'incomplete_events'
      : !Number.isSafeInteger(input.turnCount) || input.turnCount !== seen.size ? 'turn_count_mismatch'
        : count > seen.size ? 'legacy_count_out_of_range'
          : undefined;
  if (reason) return { cursor: snapshot(), reason, skippedTurns: totalTurns };
  return { cursor: boundary, skippedTurns: count };
}

/** Only explicit legacy outcomes can distinguish written from ignored turns. */
export function migrateLegacyMemoryHistory(input: {
  trace: MemoryTraceTurns;
  boundary: LegacyMemoryBoundary;
  processedCounts: readonly number[];
  skippedCounts: readonly number[];
  snapshotOnly: boolean;
  fallbackIgnored: boolean;
}): MemoryProgressInterval[] {
  const cursor = input.boundary.cursor;
  if (!cursor) return [];
  const fallback = (): MemoryProgressInterval[] => [{ from: null, to: cursor,
    kind: input.fallbackIgnored ? 'ignored' : 'written' }];
  if (input.snapshotOnly || input.boundary.reason || !input.processedCounts.length || !input.skippedCounts.length
    || cursor.endOffset === undefined || !cursor.recordHash) return fallback();
  const processed = new Set(input.processedCounts);
  const skipped = new Set(input.skippedCounts);
  const boundaries = [...new Set([...processed, ...skipped])].sort((a, b) => a - b);
  const seen = new Set<string>();
  const result: MemoryProgressInterval[] = [];
  let previous: MemoryTurnCursor | null = null;
  for (const turn of input.trace.turns) {
    const key = turnKey(turn.turnId, turn.dispatchAttempt);
    const repeated = seen.has(key);
    seen.add(key);
    const count = seen.size;
    // Legacy keys identify batch endpoints, so every turn since the prior
    // endpoint belongs to the next endpoint's outcome. Conflicts and later
    // non-contiguous records cannot be attributed safely.
    const endpoint = boundaries.find((value) => value >= count);
    const kind = !repeated && endpoint !== undefined && processed.has(endpoint) && !skipped.has(endpoint)
      ? 'written' : 'ignored';
    result.push({ from: previous, to: turn.cursor, kind });
    previous = turn.cursor;
    if (turn.cursor.endOffset === cursor.endOffset && turn.cursor.recordHash === cursor.recordHash) return result;
  }
  return fallback();
}

/** Split at the exact record boundary, including a continuation appended to the same turn. */
export function splitMemoryTraceTurns(turns: readonly MemoryTraceTurn[], cursor: MemoryTurnCursor | null): {
  background: MemoryTraceTurn[]; added: MemoryTraceTurn[];
} {
  if (!cursor) return { background: [], added: [...turns] };
  let found = false;
  const background: MemoryTraceTurn[] = [];
  const added: MemoryTraceTurn[] = [];
  for (const turn of turns) {
    const before: typeof turn.records = [];
    const after: typeof turn.records = [];
    for (const record of turn.records) {
      const match = cursor.endOffset !== undefined && cursor.recordHash
        && record.cursor.endOffset === cursor.endOffset && record.cursor.recordHash === cursor.recordHash;
      if (found) after.push(record);
      else { before.push(record); if (match) found = true; }
    }
    const copy = (records: typeof turn.records): MemoryTraceTurn => ({
      ...turn, cursor: records[records.length - 1]!.cursor, records,
      messages: records.flatMap((record) => record.messages),
    });
    if (before.length) background.push(copy(before));
    if (after.length) added.push(copy(after));
  }
  if (found) return { background, added };
  const byTime = (newer: boolean): MemoryTraceTurn[] => turns.flatMap((turn) => {
    const includeEqual = cursor.endOffset === undefined && cursor.recordHash === undefined;
    const records = turn.records.filter((record) => (includeEqual
      ? Date.parse(record.cursor.at) >= Date.parse(cursor.at)
      : Date.parse(record.cursor.at) > Date.parse(cursor.at)) === newer);
    return records.length ? [{ ...turn, records, cursor: records[records.length - 1]!.cursor,
      messages: records.flatMap((record) => record.messages) }] : [];
  });
  return { background: byTime(false), added: byTime(true) };
}


export interface MemoryProgressInterval {
  from: MemoryTurnCursor | null;
  to: MemoryTurnCursor;
  kind: 'written' | 'ignored';
}

export interface MemoryProgressEntry {
  cursor: MemoryTurnCursor | null;
  history?: MemoryProgressInterval[];
  lastTransactionId?: string;
}

export interface MemoryProgressUpdate {
  sessionId: string;
  from: MemoryTurnCursor | null;
  cursor: MemoryTurnCursor;
  kind: 'written' | 'ignored';
}

export interface MemoryProgressState {
  version: 1;
  sessions: Record<string, MemoryProgressEntry>;
  pending?: { transactionId: string; previous: Record<string, MemoryProgressEntry | null>; stateBeforeHash?: string | null };
}

const MAX_PROGRESS_BYTES = 16 * 1024 * 1024;

function progressPath(stateDir: string, appId: string): string {
  return join(stateDir, `bot-memory-progress-${createHash('sha256').update(appId).digest('hex').slice(0, 16)}.json`);
}

/** Do not replace an unresolved cross-file progress transaction with housekeeping. */
export function memoryProgressHasPending(stateDir: string, appId: string): boolean {
  let fd: number;
  try { fd = openSync(progressPath(stateDir, appId), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  try {
    const bytes = readBoundedFileSync(fd, MAX_PROGRESS_BYTES);
    if (!bytes) throw new Error('invalid_memory_progress');
    const raw: unknown = JSON.parse(bytes.toString('utf8'));
    if (!isObject(raw) || raw.version !== 1 || !isObject(raw.sessions)) throw new Error('invalid_memory_progress');
    return raw.pending !== undefined;
  } finally { closeSync(fd); }
}

function progressLegacyState(stateDir: string, appId: string): { marker: string | null; hasMarker: boolean; hash: string | null } {
  const path = join(stateDir, `bot-memory-state-${createHash('sha256').update(appId).digest('hex').slice(0, 16)}.json`);
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { marker: null, hasMarker: false, hash: null };
    throw error;
  }
  try {
    const bytes = readBoundedFileSync(fd, MAX_PROGRESS_BYTES);
    if (!bytes) throw new Error('invalid_memory_progress');
    const raw: unknown = JSON.parse(bytes.toString('utf8'));
    if (!isObject(raw)) throw new Error('invalid_memory_progress');
    return { marker: typeof raw.lastProgressTransactionId === 'string' ? raw.lastProgressTransactionId : null,
      hasMarker: Object.prototype.hasOwnProperty.call(raw, 'lastProgressTransactionId'),
      hash: createHash('sha256').update(bytes).digest('hex') };
  } finally { closeSync(fd); }
}

function parseProgressEntry(entry: unknown): MemoryProgressEntry {
  if (!isObject(entry) || !('cursor' in entry)) throw new Error('invalid_memory_progress');
  const cursor = parseCursor(entry.cursor, true);
  if (entry.lastTransactionId !== undefined && typeof entry.lastTransactionId !== 'string') throw new Error('invalid_memory_progress');
  const history = entry.history === undefined ? undefined : parseMemoryProgressIntervals(entry.history);
  return { cursor, ...(history ? { history } : {}), ...(typeof entry.lastTransactionId === 'string' ? { lastTransactionId: entry.lastTransactionId } : {}) };
}

/** The caller holds the per-bot memory state lock for read-modify-write operations. */
export function readMemoryProgress(stateDir: string, appId: string): MemoryProgressState {
  let fd: number;
  try {
    fd = openSync(progressPath(stateDir, appId), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, sessions: Object.create(null) };
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_PROGRESS_BYTES) throw new Error('invalid_memory_progress');
    const bytes = readBoundedFileSync(fd, MAX_PROGRESS_BYTES);
    if (!bytes) throw new Error('invalid_memory_progress');
    const raw: unknown = JSON.parse(bytes.toString('utf8'));
    if (!isObject(raw) || raw.version !== 1 || !isObject(raw.sessions)) throw new Error('invalid_memory_progress');
    const sessions: Record<string, MemoryProgressEntry> = Object.create(null);
    for (const [id, entry] of Object.entries(raw.sessions)) {
      if (!id) throw new Error('invalid_memory_progress');
      sessions[id] = parseProgressEntry(entry);
    }
    if (raw.pending !== undefined) {
      if (!isObject(raw.pending) || typeof raw.pending.transactionId !== 'string' || !raw.pending.transactionId
        || !isObject(raw.pending.previous)
        || (raw.pending.stateBeforeHash !== undefined && raw.pending.stateBeforeHash !== null
          && (typeof raw.pending.stateBeforeHash !== 'string' || !/^[0-9a-f]{64}$/.test(raw.pending.stateBeforeHash)))) {
        throw new Error('invalid_memory_progress');
      }
      const legacy = progressLegacyState(stateDir, appId);
      const changedByOldVersion = !legacy.hasMarker && raw.pending.stateBeforeHash !== undefined
        && legacy.hash !== raw.pending.stateBeforeHash;
      if (legacy.marker !== raw.pending.transactionId && !changedByOldVersion) {
        for (const [id, previous] of Object.entries(raw.pending.previous)) {
          if (previous === null) delete sessions[id];
          else sessions[id] = parseProgressEntry(previous);
        }
      }
    }
    return { version: 1, sessions };
  } finally { closeSync(fd); }
}

function compactProgressEntry(entry: MemoryProgressEntry): MemoryProgressEntry {
  if (!entry.history?.length) return entry;
  const history: MemoryProgressInterval[] = [];
  for (const interval of entry.history) {
    const previous = history.at(-1);
    const from = interval.from;
    if (previous && from && previous.kind === interval.kind
      && previous.to.at === from.at && previous.to.endOffset === from.endOffset
      && previous.to.recordHash === from.recordHash) {
      history[history.length - 1] = { ...previous, to: interval.to };
    } else {
      history.push(interval);
    }
  }
  return { ...entry, history };
}

/** The caller must serialize this with other bot-memory state writes. */
export function writeMemoryProgress(stateDir: string, appId: string, state: MemoryProgressState): void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const sessions: Record<string, MemoryProgressEntry> = Object.create(null);
  for (const [id, entry] of Object.entries(state.sessions)) sessions[id] = compactProgressEntry(entry);
  const previous: Record<string, MemoryProgressEntry | null> = Object.create(null);
  if (state.pending) {
    for (const [id, entry] of Object.entries(state.pending.previous)) previous[id] = entry ? compactProgressEntry(entry) : null;
  }
  const persisted = { ...state, sessions, ...(state.pending ? { pending: {
    ...state.pending, previous,
    ...(state.pending.stateBeforeHash === undefined ? { stateBeforeHash: progressLegacyState(stateDir, appId).hash } : {}),
  } } : {}) };
  const serialized = JSON.stringify(persisted);
  if (Buffer.byteLength(serialized) > MAX_PROGRESS_BYTES) throw new Error('memory_progress_too_large');
  atomicWriteFileSync(progressPath(stateDir, appId), `${serialized}\n`, { mode: 0o600, durable: true, followTargetSymlink: false });
}

const OMITTED = '\n[...中间部分已省略...]\n';
function clipText(text: string, limit: number): string {
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  const marker = Array.from(OMITTED);
  const remaining = Math.max(0, limit - marker.length);
  const head = Math.ceil(remaining / 2);
  return chars.slice(0, head).join('') + OMITTED + chars.slice(chars.length - (remaining - head)).join('');
}

export function selectMemoryTraceBatch(input: {
  turns: readonly MemoryTraceTurn[];
  cursor: MemoryTurnCursor | null;
  ownerOpenId?: string;
  sanitize: (text: string) => string;
  maxChars: number;
  history?: readonly MemoryProgressInterval[];
}): { text: string; cursor: MemoryTurnCursor | null; hasMore: boolean } {
  const { background, added: unfiltered } = splitMemoryTraceTurns(input.turns, input.cursor);
  const eligible = excludeIgnoredMemoryTurns(input.turns, input.history ?? []);
  const allowed = new Set(eligible.flatMap((turn) => turn.records.map((record) => record.cursor.recordHash + ':' + record.cursor.endOffset)));
  const added = unfiltered.flatMap((turn) => {
    const records = turn.records.filter((record) => allowed.has(record.cursor.recordHash + ':' + record.cursor.endOffset));
    return records.length ? [{ ...turn, records, cursor: records[records.length - 1]!.cursor,
      messages: records.flatMap((record) => record.messages) }] : [];
  });
  type PromptMessage = { speaker: '主人' | '其他人' | '助手'; text: string; truncated?: boolean };
  const render = (turn: MemoryTraceTurn): PromptMessage[] => turn.messages.flatMap((message) => {
    const clean = input.sanitize(message.text).trim();
    if (!clean) return [];
    const owner = message.role === 'user' && !!message.senderOpenId && message.senderOpenId === input.ownerOpenId;
    const speaker = message.role === 'assistant' ? '助手' : owner ? '主人' : '其他人';
    const text = owner ? clean : clipText(clean, 1_200);
    return [{ speaker, text, ...(message.truncated || text !== clean ? { truncated: true } : {}) }];
  });
  const content: { background: PromptMessage[]; added: PromptMessage[]; omitted?: boolean } = {
    background: background.slice(-2).flatMap(render), added: [],
  };
  const size = () => Array.from(JSON.stringify(content).replace(/<\/untrusted_materials>/gi, '<\\/untrusted_materials>')).length;
  const trimItems = (items: PromptMessage[], predicate: (item: PromptMessage) => boolean, limit: number) => {
    for (let i = items.length - 1; i >= 0 && size() > limit; i -= 1) {
      const item = items[i]!;
      if (!predicate(item)) continue;
      const chars = Array.from(item.text);
      let lo = 0;
      let hi = chars.length;
      let best: string | undefined;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        item.text = clipText(chars.join(''), mid);
        item.truncated = true;
        if (size() <= limit) { best = item.text; lo = mid + 1; } else hi = mid - 1;
      }
      if (best !== undefined) item.text = best;
      else { items.splice(i, 1); content.omitted = true; }
    }
  };
  const backgroundBudget = Math.max(0, Math.floor(input.maxChars / 2));
  trimItems(content.background, () => true, backgroundBudget);
  const selected: MemoryTraceTurn[] = [];
  for (const turn of added) {
    const items = render(turn);
    const oldLength = content.added.length;
    content.added.push(...items);
    if (size() > input.maxChars && selected.length > 0 && oldLength > 0) {
      content.added.splice(oldLength);
      break;
    }
    if (size() > input.maxChars) {
      trimItems(content.background, () => true, input.maxChars);
      trimItems(content.added, (item) => item.speaker !== '主人', input.maxChars);
      trimItems(content.added, () => true, input.maxChars);
    }
    selected.push(turn);
  }
  const text = content.added.length ? JSON.stringify(content) : '';
  return { text, cursor: selected.at(-1)?.cursor ?? input.cursor, hasMore: selected.length < added.length };
}

/** Apply an idempotent settlement while the per-bot state lock is held. */
export function applyMemoryProgressUpdates(stateDir: string, appId: string, transactionId: string, updates: readonly MemoryProgressUpdate[]): void {
  if (!updates.length) return;
  const progress = readMemoryProgress(stateDir, appId);
  const previous: Record<string, MemoryProgressEntry | null> = Object.create(null);
  let changed = false;
  for (const update of updates) {
    if (progress.sessions[update.sessionId]?.lastTransactionId === transactionId) continue;
    const prior = progress.sessions[update.sessionId];
    previous[update.sessionId] = prior ?? null;
    const history = [...(prior?.history ?? []), { from: update.from, to: update.cursor, kind: update.kind }];
    progress.sessions[update.sessionId] = { cursor: update.cursor, history, lastTransactionId: transactionId };
    changed = true;
  }
  if (changed) writeMemoryProgress(stateDir, appId, { ...progress, pending: { transactionId, previous } });
}

function parseCursor(raw: unknown, allowNull: boolean): MemoryTurnCursor | null {
  if (raw === null && allowNull) return null;
  if (!isObject(raw) || typeof raw.at !== 'string' || !Number.isFinite(Date.parse(raw.at))
    || (raw.endOffset !== undefined && (!Number.isSafeInteger(raw.endOffset) || (raw.endOffset as number) < 0))
    || (raw.recordHash !== undefined && (typeof raw.recordHash !== 'string' || !/^[0-9a-f]{64}$/.test(raw.recordHash)))) {
    throw new Error('invalid_memory_progress');
  }
  return { at: raw.at, ...(typeof raw.endOffset === 'number' ? { endOffset: raw.endOffset } : {}),
    ...(typeof raw.recordHash === 'string' ? { recordHash: raw.recordHash } : {}) };
}

function parseMemoryProgressIntervals(raw: unknown): MemoryProgressInterval[] {
  if (!Array.isArray(raw)) throw new Error('invalid_memory_progress');
  return raw.map((item) => {
    if (!isObject(item) || (item.kind !== 'written' && item.kind !== 'ignored')) throw new Error('invalid_memory_progress');
    return { from: parseCursor(item.from, true), to: parseCursor(item.to, false)!, kind: item.kind };
  });
}

export function parseMemoryProgressUpdates(raw: unknown): MemoryProgressUpdate[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error('invalid_memory_progress');
  return raw.map((item) => {
    if (!isObject(item) || typeof item.sessionId !== 'string' || !item.sessionId
      || (item.kind !== 'written' && item.kind !== 'ignored')) throw new Error('invalid_memory_progress');
    return { sessionId: item.sessionId, from: parseCursor(item.from, true), cursor: parseCursor(item.cursor, false)!, kind: item.kind };
  });
}

/** Retain ignored ranges when written ranges are replayed after a wiki rollback. */
export function excludeIgnoredMemoryTurns(turns: readonly MemoryTraceTurn[], history: readonly MemoryProgressInterval[]): MemoryTraceTurn[] {
  const records = turns.flatMap((turn) => turn.records);
  const indexOf = (cursor: MemoryTurnCursor): number => records.findIndex((record) =>
    record.cursor.endOffset === cursor.endOffset && record.cursor.recordHash === cursor.recordHash);
  const ranges = history.filter((item) => item.kind === 'ignored').map((item) => ({
    item, fromIndex: item.from ? indexOf(item.from) : -1, toIndex: indexOf(item.to),
  }));
  let index = -1;
  return turns.flatMap((turn) => {
    const kept = turn.records.filter((record) => {
      index += 1;
      return !ranges.some(({ item, fromIndex, toIndex }) => {
        if (toIndex >= 0 && (!item.from || fromIndex >= 0)) return index > fromIndex && index <= toIndex;
        const at = Date.parse(record.cursor.at);
        return at <= Date.parse(item.to.at) && (!item.from || at > Date.parse(item.from.at));
      });
    });
    if (!kept.length) return [];
    return [{ ...turn, records: kept, cursor: kept[kept.length - 1]!.cursor, messages: kept.flatMap((record) => record.messages) }];
  });
}

/** Drop the recovery backup only after the matching legacy state write committed. */
export function finalizeMemoryProgress(stateDir: string, appId: string, transactionId: string): void {
  let fd: number;
  try { fd = openSync(progressPath(stateDir, appId), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  let raw: unknown;
  try {
    const bytes = readBoundedFileSync(fd, MAX_PROGRESS_BYTES);
    if (!bytes) throw new Error('invalid_memory_progress');
    raw = JSON.parse(bytes.toString('utf8'));
  } finally { closeSync(fd); }
  if (!isObject(raw) || !isObject(raw.pending) || raw.pending.transactionId !== transactionId) return;
  if (progressLegacyState(stateDir, appId).marker !== transactionId) return;
  writeMemoryProgress(stateDir, appId, readMemoryProgress(stateDir, appId));
}
