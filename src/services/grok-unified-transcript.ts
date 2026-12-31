/**
 * Read Grok Build 2.x unified's agent-host SQLite transcript.
 *
 * A session root is a protobuf DAG. Field 8 contains turn projections (native
 * prompt identity and terminal outcome); field 1 contains content-addressed AI
 * SDK model-context messages. host-native projections often contain no
 * assistant steps at all, so the visible answer must come from field 1.
 *
 * The bridge cursor is the number of settled turn projections, NOT a SQLite
 * byte offset. An unfinished trailing turn may replay its stable user UUID on
 * each poll; CodexBridgeQueue deduplicates it until the same turn gains an
 * authoritative outcome. Missing/corrupt/unreadable snapshots hold the cursor.
 */
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { CodexBridgeEvent, CodexDrainResult } from './codex-transcript.js';
import { boundSubjectForTransport, subjectFromInputObject } from './cot-subject.js';
import { grokTerminalOutcome } from './grok-turn-terminal.js';
import {
  grokAgentHostRoot,
  grokSameWorkspace,
  grokUnifiedMetaPath,
  grokUnifiedSqlitePath,
} from './grok-paths.js';
import {
  lstatNoFollowUnderRoot,
  openSafeRegularFileFd,
  pathComponentsUnderRoot,
  readSafeBoundedFileSync,
} from './safe-transcript-open.js';
import { openDatabaseSyncNow, type DatabaseSyncLike } from './sqlite-compat.js';

export const GROK_UNIFIED_EMPTY_ROOT = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const MAX_PROTOBUF_BYTES = 32 * 1024 * 1024;
const MAX_META_BYTES = 1024 * 1024;
const MAX_USAGE_BYTES = 8 * 1024 * 1024;
const MAX_ROOT_REFS = 16_384;
const BUSY_TIMEOUT_MS = 250;
const SUBAGENT_TASK_PREFIX = 'subagent-task-';
const SUBAGENT_SYSTEM_MARKER = 'You are running as a subagent under a parent agent.';

export interface GrokUnifiedSessionMeta {
  sessionId: string;
  origin?: string;
  createdAtMs?: number;
  updatedAtMs?: number;
  title?: string;
  isArchived?: boolean;
  workspacePaths: string[];
  latestRootBlobIdHex?: string;
}

interface ProtobufFields {
  bytes: Map<number, Buffer[]>;
  varints: Map<number, bigint[]>;
}

interface UnifiedTurnProjection {
  promptId: string;
  requestId?: string;
  projectedUserText: string;
  stopReason?: string;
}

interface ConversationGroup {
  messages: Record<string, unknown>[];
  userText?: string;
}

interface UnifiedUsageTurn {
  turnNumber?: unknown;
  turnId?: unknown;
  endedAt?: unknown;
}

export interface GrokUnifiedSnapshot {
  path: string;
  meta: GrokUnifiedSessionMeta;
  rootHex: string;
  /** Number of consecutive projections with an explicit terminal outcome. */
  settledTurns: number;
  firstUserText?: string;
  isSubagent: boolean;
}

interface ParsedUnifiedSnapshot extends GrokUnifiedSnapshot {
  turns: UnifiedTurnProjection[];
  positionalGroups: ConversationGroup[];
  requestGroups: Map<string, ConversationGroup>;
  usageTurns: UnifiedUsageTurn[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonemptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readJsonFile(path: string, maxBytes: number): unknown {
  try {
    const read = readSafeBoundedFileSync(path, maxBytes, grokAgentHostRoot());
    if (!read) return undefined;
    return JSON.parse(read.content.toString('utf8'));
  } catch {
    return undefined;
  }
}

/** Read and authenticate meta.json without following any session-local link. */
export function readGrokUnifiedMeta(sessionId: string): GrokUnifiedSessionMeta | undefined {
  const parsed = readJsonFile(grokUnifiedMetaPath(sessionId), MAX_META_BYTES);
  if (!isRecord(parsed) || parsed.sessionId !== sessionId) return undefined;
  const workspacePaths = Array.isArray(parsed.workspacePaths)
    ? [...new Set(parsed.workspacePaths.filter((entry): entry is string =>
      typeof entry === 'string' && entry.length > 0 && isAbsolute(entry) && !entry.includes('\0'),
    ).map(entry => resolve(entry)))]
    : [];
  const root = nonemptyString(parsed.latestRootBlobIdHex);
  return {
    sessionId,
    ...(nonemptyString(parsed.origin) ? { origin: parsed.origin as string } : {}),
    ...(finiteNumber(parsed.createdAtMs) !== undefined ? { createdAtMs: parsed.createdAtMs as number } : {}),
    ...(finiteNumber(parsed.updatedAtMs) !== undefined ? { updatedAtMs: parsed.updatedAtMs as number } : {}),
    ...(nonemptyString(parsed.title) ? { title: parsed.title as string } : {}),
    ...(typeof parsed.isArchived === 'boolean' ? { isArchived: parsed.isArchived } : {}),
    workspacePaths,
    ...(root ? { latestRootBlobIdHex: root.toLowerCase() } : {}),
  };
}

export function grokUnifiedMatchesWorkspace(
  meta: GrokUnifiedSessionMeta,
  cwd: string | undefined,
): boolean {
  // An exact UUID is sufficient for by-id resume lookup. Shared-daemon PID
  // discovery additionally requires an unambiguous workspace before selecting
  // among multiple lease hits.
  if (!cwd) return true;
  return meta.workspacePaths.length === 0
    || meta.workspacePaths.some(workspace => grokSameWorkspace(workspace, cwd));
}

export interface GrokUnifiedLocation {
  path: string;
  meta: GrokUnifiedSessionMeta;
  freshnessMs: number;
  empty: boolean;
}

/** Locate a legal meta.json + regular session.sqlite pair. Empty roots remain
 *  valid for resume, but are marked so dual-layout selection cannot let one
 *  shadow a non-empty legacy stream. */
export function locateGrokUnifiedTranscript(
  sessionId: string,
  cwd?: string,
): GrokUnifiedLocation | undefined {
  const meta = readGrokUnifiedMeta(sessionId);
  if (!meta || !grokUnifiedMatchesWorkspace(meta, cwd)) return undefined;
  const path = grokUnifiedSqlitePath(sessionId);
  const root = grokAgentHostRoot();
  const stat = lstatNoFollowUnderRoot(root, path, 'file');
  if (!stat) return undefined;
  let fallbackFreshness = stat.mtimeMs;
  const wal = lstatNoFollowUnderRoot(root, `${path}-wal`, 'file');
  if (wal) fallbackFreshness = Math.max(fallbackFreshness, wal.mtimeMs);
  return {
    path,
    meta,
    freshnessMs: meta.updatedAtMs ?? meta.createdAtMs ?? fallbackFreshness,
    empty: meta.latestRootBlobIdHex === GROK_UNIFIED_EMPTY_ROOT,
  };
}

export function isGrokUnifiedTranscriptPath(path: string): boolean {
  return basename(path) === 'session.sqlite';
}

export function grokUnifiedSessionIdFromPath(path: string): string | undefined {
  if (!isGrokUnifiedTranscriptPath(path)) return undefined;
  const sessionDir = dirname(path);
  const sessionsDir = dirname(sessionDir);
  if (basename(sessionsDir) !== 'sessions' || basename(dirname(sessionsDir)) !== 'agent-host') return undefined;
  const sessionId = basename(sessionDir);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)
    ? sessionId
    : undefined;
}

function decodeProtobuf(data: Uint8Array): ProtobufFields {
  if (data.length > MAX_PROTOBUF_BYTES) throw new Error('unified protobuf too large');
  let offset = 0;
  const readVarint = (): bigint => {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (offset >= data.length) throw new Error('truncated unified varint');
      const byte = data[offset++]!;
      if (shift === 63n && byte > 1) throw new Error('unified varint overflow');
      value |= BigInt(byte & 0x7f) << shift;
      if (!(byte & 0x80)) return value;
    }
    throw new Error('invalid unified varint');
  };
  const bytes = new Map<number, Buffer[]>();
  const varints = new Map<number, bigint[]>();
  while (offset < data.length) {
    const tag = readVarint();
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (!Number.isSafeInteger(field) || field <= 0 || field > 0x1fffffff) {
      throw new Error('invalid unified field');
    }
    if (wire === 0) {
      const value = readVarint();
      const list = varints.get(field) ?? [];
      list.push(value);
      varints.set(field, list);
      continue;
    }
    let length: number;
    if (wire === 2) {
      const raw = readVarint();
      if (raw > BigInt(MAX_PROTOBUF_BYTES)) throw new Error('unified field too large');
      length = Number(raw);
    } else if (wire === 1) length = 8;
    else if (wire === 5) length = 4;
    else throw new Error('unsupported unified wire type');
    if (length > data.length - offset) throw new Error('truncated unified field');
    if (wire === 2) {
      const list = bytes.get(field) ?? [];
      list.push(Buffer.from(data.subarray(offset, offset + length)));
      bytes.set(field, list);
    }
    offset += length;
  }
  return { bytes, varints };
}

function firstUtf8(fields: ProtobufFields, field: number): string | undefined {
  return fields.bytes.get(field)?.[0]?.toString('utf8');
}

function firstRef(fields: ProtobufFields, field: number): string | undefined {
  const value = fields.bytes.get(field)?.[0];
  return value?.length === 32 ? value.toString('hex') : undefined;
}

function decodeStopReason(turn: ProtobufFields): string | undefined {
  // An absent outcome is an in-flight turn, not end_turn. Never infer success
  // from the presence of assistant text in the model context.
  const meta = turn.bytes.get(1000)?.[0];
  if (!meta) return undefined;
  const outcome = decodeProtobuf(meta).bytes.get(5)?.[0];
  if (!outcome) return undefined;
  const code = decodeProtobuf(outcome).varints.get(2)?.[0];
  if (code === undefined) return undefined;
  if (code === 1n) return 'end_turn';
  if (code === 2n) return 'cancelled';
  if (code === 3n) return 'error';
  return `unknown_${code.toString()}`;
}

function extractUserQuery(text: string): string | undefined {
  const open = '<user_query>';
  const close = '</user_query>';
  const start = text.indexOf(open);
  if (start < 0) return undefined;
  const closeAt = text.lastIndexOf(close);
  if (closeAt < start + open.length) return undefined;
  let innerStart = start + open.length;
  if (text.charCodeAt(innerStart) === 13 && text.charCodeAt(innerStart + 1) === 10) innerStart += 2;
  else if (text.charCodeAt(innerStart) === 10) innerStart++;
  let innerEnd = closeAt;
  if (text.charCodeAt(innerEnd - 1) === 10) innerEnd--;
  if (text.charCodeAt(innerEnd - 1) === 13) innerEnd--;
  return text.slice(innerStart, innerEnd);
}

/** Remove only known harness envelopes. Content INSIDE <user_query> is the
 *  user's literal input and is extracted before any noise stripping. */
export function cleanGrokUnifiedUserText(text: string): string {
  const query = extractUserQuery(text);
  if (query !== undefined) return query;
  return text
    .replace(/<user_info>[\s\S]*?<\/user_info>/gi, '')
    .replace(/<system_reminder>[\s\S]*?<\/system_reminder>/gi, '')
    .replace(/<manually_attached_skills>[\s\S]*?<\/manually_attached_skills>/gi, '')
    .replace(/^<timestamp>[\s\S]*?<\/timestamp>\s*/i, '')
    .trim();
}

function userMessageText(message: Record<string, unknown>): string | undefined {
  const texts: string[] = [];
  if (typeof message.content === 'string') texts.push(message.content);
  else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') texts.push(part.text);
    }
  }
  for (const text of texts) {
    const query = extractUserQuery(text);
    if (query !== undefined) return query;
  }
  const cleaned = cleanGrokUnifiedUserText(texts.join('\n'));
  return cleaned || undefined;
}

function userMessageRequestId(message: Record<string, unknown>): string | undefined {
  if (!isRecord(message.providerOptions) || !isRecord(message.providerOptions.cursor)) return undefined;
  return nonemptyString(message.providerOptions.cursor.requestId);
}

function textHasSubagentMarker(text: string): boolean {
  const start = text.indexOf('<user_query>');
  const closeAt = text.lastIndexOf('</user_query>');
  const outside = start >= 0 && closeAt >= start
    ? `${text.slice(0, start)}${text.slice(closeAt + '</user_query>'.length)}`
    : text;
  return outside.includes('<system_reminder>') && outside.includes(SUBAGENT_SYSTEM_MARKER);
}

function messageHasSubagentMarker(message: Record<string, unknown>): boolean {
  if (typeof message.content === 'string') return textHasSubagentMarker(message.content);
  return Array.isArray(message.content) && message.content.some(part =>
    isRecord(part) && typeof part.text === 'string' && textHasSubagentMarker(part.text));
}

function usageTimeForTurn(
  usageTurns: readonly UnifiedUsageTurn[],
  turn: UnifiedTurnProjection,
  index: number,
  total: number,
): number | undefined {
  const byIdentity = usageTurns.find(entry =>
    (turn.requestId && entry.turnId === turn.requestId) || entry.turnId === turn.promptId);
  const byNumber = usageTurns.length === total
    ? usageTurns.find(entry => entry.turnNumber === index + 1)
    : undefined;
  const endedAt = (byIdentity ?? byNumber)?.endedAt;
  if (typeof endedAt === 'number' && Number.isFinite(endedAt)) {
    return endedAt < 1e12 ? endedAt * 1000 : endedAt;
  }
  if (typeof endedAt === 'string') {
    const parsed = Date.parse(endedAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function activityPreview(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

function printableResult(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  try { return JSON.stringify(value) ?? ''; } catch { return ''; }
}

function projectConversation(messages: readonly Record<string, unknown>[], idPrefix: string): {
  finalText: string;
  events: CodexBridgeEvent[];
} {
  const events: CodexBridgeEvent[] = [];
  let finalParts: string[] = [];
  const dropFinal = () => { finalParts = []; };
  const pushCot = (uuid: string, cotEntries: NonNullable<CodexBridgeEvent['cotEntries']>) => {
    events.push({ uuid, timestampMs: 0, kind: 'cot', text: '', cotEntries });
  };
  messages.forEach((message, messageIndex) => {
    const role = message.role;
    if (role === 'assistant') {
      const parts = Array.isArray(message.content) ? message.content : [];
      const textParts = typeof message.content === 'string'
        ? [message.content]
        : parts.filter(part => isRecord(part) && part.type === 'text' && typeof part.text === 'string')
          .map(part => (part as { text: string }).text);
      const hasInterruption = parts.some(part => isRecord(part) && part.type === 'tool-call');
      if (hasInterruption) {
        const narration = textParts.join('').trim();
        if (narration) {
          pushCot(`${idPrefix}:narration:${messageIndex}`, [{ kind: 'text', text: narration }]);
        }
        dropFinal();
      } else if (textParts.length > 0) {
        finalParts.push(...textParts);
      }
      parts.forEach((part, partIndex) => {
        if (!isRecord(part) || part.type !== 'tool-call') return;
        const id = nonemptyString(part.toolCallId);
        if (!id) return;
        const name = nonemptyString(part.toolName) ?? 'tool';
        const args = printableResult(part.args);
        const subject = boundSubjectForTransport(subjectFromInputObject(part.args)
          || (isRecord(part.args) && typeof part.args.target_file === 'string' ? part.args.target_file : ''));
        pushCot(`${idPrefix}:tool:${messageIndex}:${partIndex}`, [{
          kind: 'tool_call', id, name, args: activityPreview(args, 600),
          ...(subject ? { subject } : {}),
        }]);
      });
      // Reasoning remains private, matching legacy agent_thought_chunk handling.
      return;
    }
    if (role === 'tool') {
      dropFinal();
      const parts = Array.isArray(message.content) ? message.content : [];
      parts.forEach((part, partIndex) => {
        if (!isRecord(part) || part.type !== 'tool-result') return;
        const id = nonemptyString(part.toolCallId) ?? nonemptyString(message.id);
        if (!id) return;
        const result = Array.isArray(part.experimental_content) && part.experimental_content.length > 0
          ? part.experimental_content.map(item => isRecord(item) && typeof item.text === 'string' ? item.text : '')
            .filter(Boolean).join('\n')
          : printableResult(part.result);
        pushCot(`${idPrefix}:result:${messageIndex}:${partIndex}`, [{
          kind: 'tool_result', id, result: activityPreview(result, 800),
        }]);
      });
    }
  });
  return { finalText: finalParts.join('').trim(), events };
}

function unifiedNoFollowRoot(path: string): string {
  const logical = grokAgentHostRoot();
  if (pathComponentsUnderRoot(logical, path)) return logical;
  // procfs/lsof paths are physical when a configured HOME crosses a symlink.
  return realpathSync(logical);
}

function openUnifiedDatabase(path: string): {
  db: DatabaseSyncLike;
  close: () => void;
} {
  const root = unifiedNoFollowRoot(path);
  const pinned = [openSafeRegularFileFd(path, root)];
  // Opening the real path (rather than /proc/self/fd) is required for WAL
  // sidecar lookup. Pin and validate all three files for the connection's whole
  // lifetime, and re-check the main inode after SQLite has opened it.
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${path}${suffix}`;
    try { lstatSync(sidecar); } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      throw error;
    }
    // A symlink is deliberately NOT treated like an absent optional sidecar.
    pinned.push(openSafeRegularFileFd(sidecar, root));
  }
  let db: DatabaseSyncLike | null = null;
  try {
    db = openDatabaseSyncNow(path, { readOnly: true });
    if (!db) throw new Error('unified SQLite engine unavailable');
    const connection = db;
    const current = lstatNoFollowUnderRoot(root, path, 'file');
    if (!current || current.dev !== pinned[0]!.stat.dev || current.ino !== pinned[0]!.stat.ino
      || fstatSync(pinned[0]!.fd).ino !== pinned[0]!.stat.ino) {
      throw new Error('unified SQLite identity changed during open');
    }
    connection.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}; PRAGMA query_only=ON; BEGIN;`);
    return {
      db: connection,
      close: () => {
        try { connection.exec('ROLLBACK'); } catch { /* BEGIN/read may have failed */ }
        try { connection.close(); } finally {
          for (const file of pinned) {
            try { closeSync(file.fd); } catch { /* already closed */ }
          }
        }
      },
    };
  } catch (error) {
    try { db?.close(); } catch { /* best effort */ }
    for (const file of pinned) {
      try { closeSync(file.fd); } catch { /* best effort */ }
    }
    throw error;
  }
}

function sameUnifiedSqlitePath(left: string, right: string): boolean {
  if (resolve(left) === resolve(right)) return true;
  try { return realpathSync(left) === realpathSync(right); } catch { return false; }
}

function readUnifiedSnapshot(path: string): ParsedUnifiedSnapshot | undefined {
  const sessionId = basename(dirname(path));
  const meta = readGrokUnifiedMeta(sessionId);
  if (!meta || !sameUnifiedSqlitePath(path, grokUnifiedSqlitePath(sessionId))) return undefined;
  let opened: ReturnType<typeof openUnifiedDatabase> | undefined;
  try {
    opened = openUnifiedDatabase(path);
    const { db } = opened;
    const manifestRow = db.prepare(
      'SELECT value FROM ItemTable WHERE key = ? AND length(value) <= ?',
    ).get('agentHost:sessionManifest', MAX_META_BYTES) as { value?: unknown } | undefined;
    const manifestValue = manifestRow?.value;
    const manifestText = typeof manifestValue === 'string' ? manifestValue
      : manifestValue instanceof Uint8Array ? Buffer.from(manifestValue).toString('utf8') : undefined;
    if (!manifestText) return undefined;
    const manifest: unknown = JSON.parse(manifestText);
    if (!isRecord(manifest) || (manifest.sessionId !== undefined && manifest.sessionId !== sessionId)) return undefined;
    if (meta.latestRootBlobIdHex !== undefined && !SHA256_HEX_RE.test(meta.latestRootBlobIdHex)) return undefined;
    const manifestRoot = nonemptyString(manifest.latestRootBlobIdHex)?.toLowerCase();
    if (manifestRoot !== undefined && !SHA256_HEX_RE.test(manifestRoot)) return undefined;
    const rootHex = meta.latestRootBlobIdHex ?? manifestRoot;
    if (!rootHex) return undefined;

    const blobStmt = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ? AND length(value) <= ?');
    const blobCache = new Map<string, Buffer | null>();
    const readBlob = (hex: string): Buffer | null => {
      if (!SHA256_HEX_RE.test(hex)) return null;
      const normalized = hex.toLowerCase();
      if (blobCache.has(normalized)) return blobCache.get(normalized)!;
      const row = blobStmt.get(`agentKv:blob:${normalized}`, MAX_PROTOBUF_BYTES) as { value?: unknown } | undefined;
      const value = row?.value;
      const data = value instanceof Uint8Array ? Buffer.from(value)
        : typeof value === 'string' ? Buffer.from(value, 'utf8') : null;
      // The key is content addressing, not just an opaque lookup label.
      const valid = data && createHash('sha256').update(data).digest('hex') === normalized ? data : null;
      blobCache.set(normalized, valid);
      return valid;
    };

    if (rootHex === GROK_UNIFIED_EMPTY_ROOT) {
      return { path, meta, rootHex, settledTurns: 0, isSubagent: false,
        turns: [], positionalGroups: [], requestGroups: new Map(), usageTurns: [] };
    }
    const rootData = readBlob(rootHex);
    if (!rootData || rootData.length === 0) return undefined;
    const root = decodeProtobuf(rootData);
    const containerRefs = root.bytes.get(8) ?? [];
    const messageRefs = root.bytes.get(1) ?? [];
    if (containerRefs.length + messageRefs.length > MAX_ROOT_REFS) return undefined;

    const turns: UnifiedTurnProjection[] = [];
    let isSubagent = false;
    for (const containerRef of containerRefs) {
      if (containerRef.length !== 32) continue;
      const containerData = readBlob(containerRef.toString('hex'));
      if (!containerData) return undefined;
      const container = decodeProtobuf(containerData);
      for (const turnData of container.bytes.get(1) ?? []) {
        const turn = decodeProtobuf(turnData);
        const userRef = firstRef(turn, 1);
        if (!userRef) continue;
        const userData = readBlob(userRef);
        if (!userData) return undefined;
        const user = decodeProtobuf(userData);
        const requestId = firstUtf8(turn, 3);
        const promptId = firstUtf8(user, 2) ?? firstUtf8(turn, 10) ?? requestId;
        if (!promptId) continue;
        const isNotification = (user.bytes.get(15)?.length ?? 0) > 0;
        // Passive host/background turns are neither business cursor entries nor
        // evidence that the parent itself is a child agent.
        if (isNotification) continue;
        isSubagent ||= promptId.startsWith(SUBAGENT_TASK_PREFIX);
        turns.push({
          promptId,
          ...(requestId ? { requestId } : {}),
          projectedUserText: firstUtf8(user, 1) ?? '',
          stopReason: decodeStopReason(turn),
        });
      }
    }

    const messages: Record<string, unknown>[] = [];
    for (const ref of messageRefs) {
      if (ref.length !== 32) return undefined;
      const data = readBlob(ref.toString('hex'));
      if (!data) return undefined;
      try {
        const parsed: unknown = JSON.parse(data.toString('utf8'));
        if (!isRecord(parsed)) continue;
        if (parsed.role === 'user' && messageHasSubagentMarker(parsed)) isSubagent = true;
        messages.push(parsed);
      } catch {
        // A non-JSON field-1 node is a valid non-message DAG member.
      }
    }

    const knownRequests = new Set(turns.map(turn => turn.requestId).filter((id): id is string => !!id));
    const positionalGroups: ConversationGroup[] = [];
    const requestGroups = new Map<string, ConversationGroup>();
    let currentRequest: ConversationGroup | null = null;
    let currentPositional: ConversationGroup | null = null;
    for (const message of messages) {
      if (message.role === 'system') continue;
      if (message.role === 'user') {
        const requestId = userMessageRequestId(message);
        const text = userMessageText(message);
        currentRequest = null;
        currentPositional = null;
        if (requestId) {
          const group: ConversationGroup = { messages: [], ...(text ? { userText: text } : {}) };
          requestGroups.set(requestId, group);
          currentRequest = group;
          if (knownRequests.has(requestId) || text) {
            positionalGroups.push(group);
            currentPositional = group;
          }
        } else if (text) {
          currentPositional = { messages: [], userText: text };
          positionalGroups.push(currentPositional);
        }
        continue;
      }
      if (message.role === 'assistant' || message.role === 'tool') {
        currentRequest?.messages.push(message);
        // A request-bound group is also the current positional group; do not
        // append twice when both pointers intentionally reference it.
        if (currentPositional && currentPositional !== currentRequest) currentPositional.messages.push(message);
        else if (currentPositional && !currentRequest) currentPositional.messages.push(message);
      }
    }

    const usageRaw = readJsonFile(join(dirname(path), 'usage.json'), MAX_USAGE_BYTES);
    const usageTurns = isRecord(usageRaw) && Array.isArray(usageRaw.turns)
      ? usageRaw.turns.filter(isRecord) : [];
    let settledTurns = 0;
    while (settledTurns < turns.length && turns[settledTurns]!.stopReason !== undefined) settledTurns++;
    const firstUserText = turns.map((turn, index) => {
      const group = (turn.requestId ? requestGroups.get(turn.requestId) : undefined) ?? positionalGroups[index];
      return group?.userText ?? cleanGrokUnifiedUserText(turn.projectedUserText);
    }).find(Boolean);
    return { path, meta, rootHex, settledTurns, ...(firstUserText ? { firstUserText } : {}), isSubagent,
      turns, positionalGroups, requestGroups, usageTurns };
  } catch {
    return undefined;
  } finally {
    try { opened?.close(); } catch { /* preserve the read's fail-closed result */ }
  }
}

/** Metadata used by PID filtering and /adopt discovery without exposing events. */
export function inspectGrokUnifiedSession(path: string): GrokUnifiedSnapshot | undefined {
  return readUnifiedSnapshot(path);
}

/** Current numeric cursor for resume/recovery. Unlike legacy JSONL, SQLite's
 *  byte size has no relationship to turn order. */
export function baselineGrokUnifiedTranscript(path: string): { newOffset: number; pendingTail: string } {
  const snapshot = readUnifiedSnapshot(path);
  if (!snapshot) throw new Error('Unable to baseline unified Grok transcript');
  return { newOffset: snapshot.settledTurns, pendingTail: '' };
}

export interface GrokUnifiedDrainState {
  sourcePath: string;
  announcedUserIds: string[];
}

type UnifiedDrainResult = Omit<CodexDrainResult, 'state'> & { state?: GrokUnifiedDrainState };

function unifiedDrainState(value: unknown, path: string): GrokUnifiedDrainState | undefined {
  if (!isRecord(value) || value.sourcePath !== path || !Array.isArray(value.announcedUserIds)) return undefined;
  const ids = value.announcedUserIds.filter((id): id is string => typeof id === 'string' && id.length > 0);
  return { sourcePath: path, announcedUserIds: ids.slice(-2048) };
}

export function drainGrokUnifiedTranscript(
  path: string,
  fromOffset: number,
  options: { includePublicActivity?: boolean; adoptMode?: boolean; state?: unknown } = {},
): UnifiedDrainResult {
  const previousState = unifiedDrainState(options.state, path);
  const announcedUsers = new Set(previousState?.announcedUserIds ?? []);
  const state = (): GrokUnifiedDrainState => ({
    sourcePath: path,
    announcedUserIds: [...announcedUsers].slice(-2048),
  });
  if (!Number.isSafeInteger(fromOffset) || fromOffset < 0) {
    return { events: [], newOffset: 0, pendingTail: '', ...(previousState ? { state: state() } : {}) };
  }
  const snapshot = readUnifiedSnapshot(path);
  if (!snapshot) return {
    events: [], newOffset: fromOffset, pendingTail: '', readKind: 'skip',
    ...(previousState ? { state: state() } : {}),
  };
  if (fromOffset > snapshot.turns.length) {
    // A native rewind can retire projections. Re-anchor to the settled prefix;
    // stable native UUIDs still protect a live queue from duplicate replay.
    return { events: [], newOffset: snapshot.settledTurns, pendingTail: '', state: state() };
  }

  const events: CodexBridgeEvent[] = [];
  let cursor = fromOffset;
  for (let index = fromOffset; index < snapshot.turns.length; index++) {
    const turn = snapshot.turns[index]!;
    const group = (turn.requestId ? snapshot.requestGroups.get(turn.requestId) : undefined)
      ?? snapshot.positionalGroups[index];
    const userText = group?.userText ?? cleanGrokUnifiedUserText(turn.projectedUserText);
    const nativeKey = turn.promptId;
    const idPrefix = `grok-unified:${snapshot.meta.sessionId}:${encodeURIComponent(nativeKey)}`;
    const timestampMs = usageTimeForTurn(snapshot.usageTurns, turn, index, snapshot.turns.length)
      ?? (options.adoptMode && index < snapshot.turns.length - 1
        ? snapshot.meta.createdAtMs ?? 0
        : snapshot.meta.updatedAtMs ?? Date.now());
    const source = { sourceSessionId: snapshot.meta.sessionId, nativeTurnId: turn.requestId ?? turn.promptId };
    const userUuid = `${idPrefix}:user`;
    if (userText && !announcedUsers.has(userUuid)) {
      events.push({ uuid: userUuid, timestampMs, kind: 'user', text: userText, ...source });
      announcedUsers.add(userUuid);
    }
    if (turn.stopReason === undefined) break;
    const projected = projectConversation(group?.messages ?? [], idPrefix);
    if (options.includePublicActivity) {
      for (const event of projected.events) {
        event.timestampMs = timestampMs;
        Object.assign(event, source);
        events.push(event);
      }
    }
    const outcome = grokTerminalOutcome(
      turn.stopReason,
      // The unified outcome has no legacy cancelTrigger metadata. A later real
      // turn in the same DAG is the conservative supersession proof: do not
      // show a failure card for the cancelled predecessor. A lone/user-stopped
      // turn remains failed, exactly like legacy non-send_now cancellation.
      (turn.stopReason === 'cancelled' || turn.stopReason === 'canceled')
        && index + 1 < snapshot.turns.length ? 'send_now' : '',
    );
    const dropSupersededText = outcome.terminalStatus === 'ambiguous'
      && outcome.terminalErrorCode === 'grok_turn_cancelled';
    events.push({
      uuid: `${idPrefix}:assistant`, timestampMs, kind: 'assistant_final',
      text: dropSupersededText ? '' : projected.finalText, ...source, ...outcome,
    });
    cursor = index + 1;
  }
  return { events, newOffset: cursor, pendingTail: '', readKind: 'read', state: state() };
}
