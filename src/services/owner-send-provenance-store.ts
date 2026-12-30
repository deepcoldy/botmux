/**
 * Privacy-safe, cross-bot structural provenance ledger for outbound
 * `im:message.send_as_user` messages on this machine.
 *
 * Why this exists:
 * - Feishu delivers messages sent via `im:message.send_as_user` as
 *   `sender_type: 'user'`.
 * - Relying only on signature text cannot identify unsigned or edited messages,
 *   and per-bot echo tables only cover the sending Bot itself.
 * - Any receiving Bot on this machine can check this structural ledger before
 *   treating an inbound `sender_type === 'user'` message as an organic human
 *   intervention that resets `botRoundGuard` counters — preventing `send_as_user`
 *   from ever automatically bypassing bot-to-bot round limits.
 *
 * Privacy & durability boundary:
 * - NEVER stores message plaintext, sender names, tokens, or secrets.
 * - Stores only `(chatId, messageId, originAppId, kind, createdAt)` and,
 *   for the brief pre-receipt WS race window (<= 60s, retired immediately on
 *   receipt or definite rejection), a canonical SHA-256 content digest.
 * - Bounded size + TTL + file lock + atomic write.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { resolvePostBody } from '../im/lark/message-parser.js';

export type OwnerSendProvenanceKind =
  | 'private_bot'
  | 'platform'
  | 'native_owner_send';

interface MessageProvenanceEntry {
  chatId: string;
  messageId: string;
  originAppId: string;
  kind: OwnerSendProvenanceKind;
  createdAt: number;
}

interface PendingProvenanceEntry {
  chatId: string;
  originAppId: string;
  kind: OwnerSendProvenanceKind;
  msgType: 'text' | 'post' | 'interactive';
  contentSha256: string;
  ownerOpenId?: string;
  ownerUnionId?: string;
  createdAt: number;
  /** Earliest createdAt across same-key retries so an earlier uncertain attempt's event remains matchable. */
  earliestCreatedAt?: number;
  attemptId?: string;
}

export interface ProvenancePrePostRollbackHandle {
  readonly dataDir: string;
  readonly originAppId: string;
  readonly requestKey: string;
  readonly attemptId: string;
  readonly chatIds: readonly string[];
  readonly writtenEntries: Record<string, PendingProvenanceEntry>;
  readonly previousEntries: Record<string, PendingProvenanceEntry>;
}

const uncommittedProvenanceMap = new Map<string, {
  committedAncestors: Record<string, PendingProvenanceEntry>;
  liveAttempts: Set<string>;
  waveAttempts: Set<string>;
}>();

function uncommittedProvenanceKey(dataDir: string, originAppId: string, requestKey: string): string {
  return `${dataDir}\0${originAppId}\0${requestKey}`;
}

interface ProvenanceStoreFile {
  schemaVersion: 1;
  messages: Record<string, MessageProvenanceEntry>;
  pending: Record<string, PendingProvenanceEntry>;
}

const EMPTY_STORE: ProvenanceStoreFile = { schemaVersion: 1, messages: {}, pending: {} };
const MAX_MESSAGE_ENTRIES = 2_048;
const MAX_PENDING_ENTRIES = 256;
const MESSAGE_TTL_MS = 24 * 60 * 60 * 1000;
/** Tight pre-receipt WS-race window (60s); retired immediately on receipt or definite rejection. */
const PENDING_TTL_MS = 60 * 1000;
const PENDING_CLOCK_SKEW_MS = 30 * 1000;
const SAFE_ID_RE = /^[A-Za-z0-9_.:-]{1,160}$/;
const OUTBOUND_AT_TAG_RE = /<at\b[^>]*>[^<]*<\/at>/gi;
const INBOUND_AT_PLACEHOLDER_RE = /@_user_\d+/g;

function storePath(dataDir: string): string {
  return join(dataDir, 'owner-send-provenance.json');
}

function messageKey(chatId: string, messageId: string): string {
  return `${chatId}\0${messageId}`;
}

function pendingKeyBase(originAppId: string, requestKey: string): string {
  return createHash('sha256').update(`${originAppId}\0${requestKey}`).digest('hex').slice(0, 32);
}

function canonicalizePlainText(value: string): string {
  return value
    .replace(/\r\n/g, '\n')
    .replace(OUTBOUND_AT_TAG_RE, '@_at_')
    .replace(INBOUND_AT_PLACEHOLDER_RE, '@_at_')
    .replace(/^> ?/gm, '')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function collectCardDigestText(value: unknown, out: string[], depth = 0): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    const clean = canonicalizePlainText(value);
    if (clean) out.push(clean);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectCardDigestText(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (typeof rec.content === 'string') {
      const clean = canonicalizePlainText(rec.content);
      if (clean) out.push(clean);
    }
    if (typeof rec.text === 'string') {
      const clean = canonicalizePlainText(rec.text);
      if (clean) out.push(clean);
    } else if (rec.text && typeof rec.text === 'object') {
      collectCardDigestText(rec.text, out, depth + 1);
    }
    if (Array.isArray(rec.elements)) collectCardDigestText(rec.elements, out, depth + 1);
    if (rec.body && typeof rec.body === 'object') collectCardDigestText(rec.body, out, depth + 1);
    if (rec.header && typeof rec.header === 'object') collectCardDigestText((rec.header as Record<string, unknown>).title, out, depth + 1);
    if (Array.isArray(rec.columns)) collectCardDigestText(rec.columns, out, depth + 1);
  }
}

/**
 * Canonical content digest shared between pre-POST outgoing payload and
 * inbound Feishu message events. Only the SHA-256 hash is ever persisted.
 */
export function computeOwnerSendContentDigest(
  msgType: string,
  content: string,
): string | null {
  if (msgType !== 'text' && msgType !== 'post' && msgType !== 'interactive') return null;
  try {
    const parsed = JSON.parse(content) as unknown;
    if (msgType === 'text') {
      const text = parsed && typeof parsed === 'object' && typeof (parsed as { text?: unknown }).text === 'string'
        ? canonicalizePlainText((parsed as { text: string }).text)
        : '';
      if (!text) return null;
      return createHash('sha256').update(`text\0${text}`).digest('hex');
    }
    if (msgType === 'interactive') {
      const chunks: string[] = [];
      collectCardDigestText(parsed, chunks, 0);
      if (chunks.length === 0) return null;
      return createHash('sha256').update(`interactive\0${chunks.join('\n')}`).digest('hex');
    }
    const body = resolvePostBody(parsed);
    const lines: string[] = [];
    for (const row of body.content) {
      if (!Array.isArray(row)) continue;
      const parts: string[] = [];
      for (const node of row) {
        if (!node || typeof node !== 'object') continue;
        const rec = node as Record<string, unknown>;
        if (rec.tag === 'text' || rec.tag === 'md' || rec.tag === 'a') {
          if (typeof rec.text === 'string') parts.push(canonicalizePlainText(rec.text));
        } else if (rec.tag === 'at') {
          parts.push('@_at_');
        }
      }
      const line = parts.join(' ').replace(/[ \t]+/g, ' ').trim();
      if (line) lines.push(line);
    }
    if (lines.length === 0) return null;
    return createHash('sha256').update(`post\0${lines.join('\n')}`).digest('hex');
  } catch {
    return null;
  }
}

function parseStore(raw: unknown, now: number): ProvenanceStoreFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...EMPTY_STORE, messages: {}, pending: {} };
  const rec = raw as Record<string, unknown>;
  if (rec.schemaVersion !== 1) return { ...EMPTY_STORE, messages: {}, pending: {} };
  const messages: Record<string, MessageProvenanceEntry> = {};
  if (rec.messages && typeof rec.messages === 'object' && !Array.isArray(rec.messages)) {
    for (const [key, val] of Object.entries(rec.messages as Record<string, unknown>)) {
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
      const entry = val as Record<string, unknown>;
      if (
        typeof entry.chatId === 'string' && SAFE_ID_RE.test(entry.chatId)
        && typeof entry.messageId === 'string' && SAFE_ID_RE.test(entry.messageId)
        && typeof entry.originAppId === 'string' && SAFE_ID_RE.test(entry.originAppId)
        && (entry.kind === 'private_bot' || entry.kind === 'platform' || entry.kind === 'native_owner_send')
        && typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt)
        && now - entry.createdAt <= MESSAGE_TTL_MS
      ) {
        messages[key] = {
          chatId: entry.chatId,
          messageId: entry.messageId,
          originAppId: entry.originAppId,
          kind: entry.kind,
          createdAt: entry.createdAt,
        };
      }
    }
  }
  const pending: Record<string, PendingProvenanceEntry> = {};
  if (rec.pending && typeof rec.pending === 'object' && !Array.isArray(rec.pending)) {
    for (const [key, val] of Object.entries(rec.pending as Record<string, unknown>)) {
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
      const entry = val as Record<string, unknown>;
      if (
        typeof entry.chatId === 'string' && SAFE_ID_RE.test(entry.chatId)
        && typeof entry.originAppId === 'string' && SAFE_ID_RE.test(entry.originAppId)
        && (entry.kind === 'private_bot' || entry.kind === 'platform' || entry.kind === 'native_owner_send')
        && (entry.msgType === 'text' || entry.msgType === 'post' || entry.msgType === 'interactive')
        && typeof entry.contentSha256 === 'string' && /^[a-f0-9]{64}$/.test(entry.contentSha256)
        && typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt)
        && now - entry.createdAt <= PENDING_TTL_MS
      ) {
        pending[key] = {
          chatId: entry.chatId,
          originAppId: entry.originAppId,
          kind: entry.kind,
          msgType: entry.msgType,
          contentSha256: entry.contentSha256,
          ...(typeof entry.ownerOpenId === 'string' && SAFE_ID_RE.test(entry.ownerOpenId) ? { ownerOpenId: entry.ownerOpenId } : {}),
          ...(typeof entry.ownerUnionId === 'string' && SAFE_ID_RE.test(entry.ownerUnionId) ? { ownerUnionId: entry.ownerUnionId } : {}),
          createdAt: entry.createdAt,
          ...(typeof entry.earliestCreatedAt === 'number' && Number.isFinite(entry.earliestCreatedAt) && entry.earliestCreatedAt <= entry.createdAt
            ? { earliestCreatedAt: entry.earliestCreatedAt }
            : {}),
          ...(typeof entry.attemptId === 'string' && SAFE_ID_RE.test(entry.attemptId) ? { attemptId: entry.attemptId } : {}),
        };
      }
    }
  }
  return { schemaVersion: 1, messages, pending };
}

function readStoreUnlocked(path: string, now: number): ProvenanceStoreFile {
  if (!existsSync(path)) return { ...EMPTY_STORE, messages: {}, pending: {} };
  try {
    return parseStore(JSON.parse(readFileSync(path, 'utf8')), now);
  } catch {
    return { ...EMPTY_STORE, messages: {}, pending: {} };
  }
}

function readStoreForMutationUnlocked(path: string, now: number): ProvenanceStoreFile {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return { ...EMPTY_STORE, messages: {}, pending: {} };
    }
    // Fail closed on EACCES / EIO / EISDIR so a read fault can never silently
    // wipe other bots' recorded provenance entries on rewrite.
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Throw so callers do not silently overwrite a corrupt provenance ledger.
    const syntaxErr = new Error('corrupt_provenance_json');
    (syntaxErr as NodeJS.ErrnoException).code = 'CORRUPT_PROVENANCE';
    throw syntaxErr;
  }
  return parseStore(parsed, now);
}

function mutateStore(
  dataDir: string,
  now: number,
  fn: (store: ProvenanceStoreFile) => void,
  lockMaxWaitMs = 5_000,
): void {
  if (!dataDir) {
    throw new Error('missing_data_dir');
  }
  const path = storePath(dataDir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  withFileLockSync(path, () => {
    const store = readStoreForMutationUnlocked(path, now);
    fn(store);
    const trimmedMessages = Object.entries(store.messages)
      .sort((a, b) => b[1].createdAt - a[1].createdAt)
      .slice(0, MAX_MESSAGE_ENTRIES);
    const trimmedPending = Object.entries(store.pending)
      .sort((a, b) => b[1].createdAt - a[1].createdAt)
      .slice(0, MAX_PENDING_ENTRIES);
    const next: ProvenanceStoreFile = {
      schemaVersion: 1,
      messages: Object.fromEntries(trimmedMessages.reverse()),
      pending: Object.fromEntries(trimmedPending.reverse()),
    };
    atomicWriteFileSync(path, JSON.stringify(next), { mode: 0o600 });
  }, { maxWaitMs: lockMaxWaitMs });
}

function retirePendingPrefix(store: ProvenanceStoreFile, originAppId: string, requestKey: string): void {
  const prefix = `${pendingKeyBase(originAppId, requestKey)}:`;
  for (const key of Object.keys(store.pending)) {
    if (key.startsWith(prefix)) delete store.pending[key];
  }
}

export type ProvenancePrePostResult =
  | { ok: true; rollback: ProvenancePrePostRollbackHandle }
  | { ok: false; reason: string };

export function noteOwnerSendProvenancePrePost(
  dataDir: string,
  input: {
    requestKey: string;
    originAppId: string;
    kind: OwnerSendProvenanceKind;
    chatIds: readonly string[];
    msgType: 'text' | 'post' | 'interactive';
    content: string;
    owner?: { openId?: string; unionId?: string };
    now?: number;
    lockMaxWaitMs?: number;
  },
): ProvenancePrePostResult {
  if (!dataDir || !dataDir.trim()) return { ok: false, reason: 'missing_data_dir' };
  const now = input.now ?? Date.now();
  const digest = computeOwnerSendContentDigest(input.msgType, input.content);
  if (!digest) return { ok: false, reason: 'undigestible_payload' };
  if (!SAFE_ID_RE.test(input.originAppId)) return { ok: false, reason: 'invalid_origin_app_id' };
  const chats = [...new Set(input.chatIds.filter(id => typeof id === 'string' && SAFE_ID_RE.test(id)))];
  if (chats.length === 0) return { ok: false, reason: 'missing_chat_id' };
  const keyBase = pendingKeyBase(input.originAppId, input.requestKey);
  const attemptId = randomBytes(8).toString('hex');
  const trackKey = uncommittedProvenanceKey(dataDir, input.originAppId, input.requestKey);
  const previousEntries: Record<string, PendingProvenanceEntry> = {};
  const writtenEntries: Record<string, PendingProvenanceEntry> = {};
  try {
    mutateStore(dataDir, now, store => {
      const tracked = uncommittedProvenanceMap.get(trackKey);
      const inheritingUncommitted = Boolean(tracked && tracked.liveAttempts.size > 0);
      const ancestorSnapshot: Record<string, PendingProvenanceEntry> = {};
      for (const chatId of chats) {
        const key = `${keyBase}:${chatId}`;
        const prev = store.pending[key];
        const prevUnexpired = prev && now - prev.createdAt <= PENDING_TTL_MS ? { ...prev } : undefined;
        if (inheritingUncommitted) {
          const anc = tracked!.committedAncestors[key];
          if (anc && now - anc.createdAt <= PENDING_TTL_MS) {
            previousEntries[key] = { ...anc };
          }
        } else if (prevUnexpired) {
          previousEntries[key] = prevUnexpired;
          ancestorSnapshot[key] = prevUnexpired;
        }
        const ancestorOrPrev = previousEntries[key] ?? prevUnexpired;
        const earliestCreatedAt = ancestorOrPrev
          ? Math.min(ancestorOrPrev.earliestCreatedAt ?? ancestorOrPrev.createdAt, now)
          : undefined;
        const nextEntry: PendingProvenanceEntry = {
          chatId,
          originAppId: input.originAppId,
          kind: input.kind,
          msgType: input.msgType,
          contentSha256: digest,
          ...(input.owner?.openId && SAFE_ID_RE.test(input.owner.openId) ? { ownerOpenId: input.owner.openId } : {}),
          ...(input.owner?.unionId && SAFE_ID_RE.test(input.owner.unionId) ? { ownerUnionId: input.owner.unionId } : {}),
          createdAt: now,
          ...(earliestCreatedAt !== undefined && earliestCreatedAt < now ? { earliestCreatedAt } : {}),
          attemptId,
        };
        store.pending[key] = nextEntry;
        writtenEntries[key] = { ...nextEntry };
      }
      if (inheritingUncommitted) {
        tracked!.liveAttempts.add(attemptId);
        tracked!.waveAttempts.add(attemptId);
      } else {
        uncommittedProvenanceMap.set(trackKey, {
          committedAncestors: ancestorSnapshot,
          liveAttempts: new Set([attemptId]),
          waveAttempts: new Set([attemptId]),
        });
      }
    }, input.lockMaxWaitMs);
    return {
      ok: true,
      rollback: {
        dataDir,
        originAppId: input.originAppId,
        requestKey: input.requestKey,
        attemptId,
        chatIds: chats,
        writtenEntries,
        previousEntries,
      },
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    const message = err instanceof Error ? err.message : String(err);
    const reason = typeof code === 'string' && code
      ? code
      : /lock/i.test(message)
        ? 'lock_timeout'
        : 'write_failed';
    return { ok: false, reason };
  }
}

/**
 * Mark a pre-POST provenance entry as committed right before contacting Feishu
 * (in-memory O(1) update) so concurrent pre-POST rollbacks preserve it.
 */
export function commitOwnerSendProvenancePrePost(
  handle: ProvenancePrePostRollbackHandle | undefined,
): void {
  if (!handle) return;
  const trackKey = uncommittedProvenanceKey(handle.dataDir, handle.originAppId, handle.requestKey);
  const tracked = uncommittedProvenanceMap.get(trackKey);
  if (!tracked) return;
  tracked.liveAttempts.delete(handle.attemptId);
  tracked.waveAttempts.delete(handle.attemptId);
  if (tracked.liveAttempts.size === 0) {
    uncommittedProvenanceMap.delete(trackKey);
  } else {
    for (const [key, entry] of Object.entries(handle.writtenEntries)) {
      tracked.committedAncestors[key] = { ...entry };
    }
  }
}

/**
 * Roll back ONLY the specific pre-POST pending provenance entries written by an
 * attempt that failed before contacting Feishu. Preserves prior unexpired
 * committed uncertain/in-flight entries on same-key retries and never mutates
 * entries overwritten by a newer live attempt or already settled by a receipt.
 */
export function rollbackOwnerSendProvenancePrePost(
  dataDir: string,
  handle: ProvenancePrePostRollbackHandle | undefined,
  now = Date.now(),
): void {
  if (!dataDir || !handle || !SAFE_ID_RE.test(handle.originAppId) || !handle.requestKey) return;
  const trackKey = uncommittedProvenanceKey(handle.dataDir, handle.originAppId, handle.requestKey);
  const tracked = uncommittedProvenanceMap.get(trackKey);
  let ancestorsToRestore = handle.previousEntries;
  let allowedAttemptIds: Set<string> = new Set([handle.attemptId]);
  if (tracked) {
    tracked.liveAttempts.delete(handle.attemptId);
    ancestorsToRestore = tracked.committedAncestors;
    if (tracked.liveAttempts.size > 0) {
      return;
    }
    allowedAttemptIds = new Set(tracked.waveAttempts);
    uncommittedProvenanceMap.delete(trackKey);
  }
  const keyBase = pendingKeyBase(handle.originAppId, handle.requestKey);
  try {
    mutateStore(dataDir, now, store => {
      for (const chatId of handle.chatIds) {
        const key = `${keyBase}:${chatId}`;
        const current = store.pending[key];
        if (!current || !current.attemptId || !allowedAttemptIds.has(current.attemptId)) continue;
        const prev = ancestorsToRestore[key];
        if (prev && now - prev.createdAt <= PENDING_TTL_MS) {
          store.pending[key] = { ...prev };
        } else {
          delete store.pending[key];
        }
      }
    });
  } catch {
    // Best-effort cleanup.
  }
}

export function noteOwnerSendProvenanceMessageId(
  dataDir: string,
  input: {
    originAppId: string;
    kind: OwnerSendProvenanceKind;
    chatIds: readonly string[];
    messageIds: readonly string[];
    requestKey?: string;
    now?: number;
  },
): void {
  const now = input.now ?? Date.now();
  if (!SAFE_ID_RE.test(input.originAppId)) return;
  const chats = [...new Set(input.chatIds.filter(id => typeof id === 'string' && SAFE_ID_RE.test(id)))];
  const ids = [...new Set(input.messageIds.filter(id => typeof id === 'string' && SAFE_ID_RE.test(id)))];
  if (chats.length === 0 || ids.length === 0) return;
  try {
    mutateStore(dataDir, now, store => {
      for (const chatId of chats) {
        for (const messageId of ids) {
          store.messages[messageKey(chatId, messageId)] = {
            chatId,
            messageId,
            originAppId: input.originAppId,
            kind: input.kind,
            createdAt: now,
          };
        }
      }
      // Immediately retire pending digest once concrete Feishu message_id is recorded,
      // preventing subsequent genuine human messages with identical short text from matching.
      if (input.requestKey) {
        retirePendingPrefix(store, input.originAppId, input.requestKey);
      }
    });
  } catch {
    // Best-effort bookkeeping must never fail after Feishu accepted the send.
  }
}

/**
 * Retire pre-POST pending digest when Feishu definitively rejected the request
 * (e.g. non-2xx HTTP / non-zero business code) so it cannot linger in pending.
 */
export function clearOwnerSendProvenancePending(
  dataDir: string,
  originAppId: string,
  requestKey: string,
  now = Date.now(),
): void {
  if (!dataDir || !SAFE_ID_RE.test(originAppId) || !requestKey) return;
  try {
    mutateStore(dataDir, now, store => {
      retirePendingPrefix(store, originAppId, requestKey);
    });
  } catch {
    // Best-effort cleanup.
  }
}

/**
 * Structural check used by `event-dispatcher` before allowing an inbound
 * `sender_type === 'user'` message to reset `botRoundGuard` counters.
 * Never depends on signature text.
 */
export function isRecordedOwnerSendProvenance(
  dataDir: string,
  chatId: string,
  message: {
    message_id?: string;
    open_message_id?: string;
    message_type?: string;
    msg_type?: string;
    content?: string;
    create_time?: string | number;
  },
  sender?: {
    sender_type?: string;
    sender_id?: { open_id?: string; union_id?: string };
  },
  now = Date.now(),
  receivingAppId?: string,
): boolean {
  if (!dataDir || !chatId || !SAFE_ID_RE.test(chatId)) return false;
  if (sender?.sender_type && sender.sender_type !== 'user') return false;
  const path = storePath(dataDir);
  if (!existsSync(path)) return false;
  const store = readStoreUnlocked(path, now);
  const candidateIds = [message.message_id, message.open_message_id]
    .filter((id): id is string => typeof id === 'string' && SAFE_ID_RE.test(id));
  for (const id of candidateIds) {
    if (store.messages[messageKey(chatId, id)]) return true;
  }
  const msgType = message.message_type ?? message.msg_type ?? '';
  if (!message.content || (msgType !== 'text' && msgType !== 'post' && msgType !== 'interactive')) return false;
  const eventAt = Number(message.create_time);
  if (!Number.isSafeInteger(eventAt) || eventAt < 0) return false;
  const digest = computeOwnerSendContentDigest(msgType, message.content);
  if (!digest) return false;
  const openId = sender?.sender_id?.open_id;
  const unionId = sender?.sender_id?.union_id;
  return Object.values(store.pending).some(entry => {
    const lowerBoundAt = entry.earliestCreatedAt ?? entry.createdAt;
    if (
      entry.chatId !== chatId
      || entry.msgType !== msgType
      || entry.contentSha256 !== digest
      || eventAt - lowerBoundAt < -PENDING_CLOCK_SKEW_MS
      || eventAt - entry.createdAt > PENDING_TTL_MS
    ) {
      return false;
    }
    const crossApp = Boolean(receivingAppId && receivingAppId !== entry.originAppId);
    if (entry.ownerUnionId && unionId) {
      return entry.ownerUnionId === unionId;
    }
    if (!crossApp && entry.ownerOpenId) {
      return openId === entry.ownerOpenId;
    }
    // Cross-app open_id values live in distinct app namespaces; when union_id
    // is unavailable on one side during the brief <=60s pre-receipt WS window,
    // exact (chatId, msgType, canonical content digest, timestamp) still proves
    // provenance without falsely rejecting app-A vs app-B open_id inequality.
    if (crossApp) {
      return true;
    }
    return !entry.ownerOpenId && !entry.ownerUnionId;
  });
}
