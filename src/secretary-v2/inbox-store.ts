import { join } from 'node:path';
import { boardDirFor, getBinding } from './bindings.js';
import { formatBeijingIso, readJsonStrict, withDirLock, writeJsonAtomic } from './fs-atomic.js';
import { SECRETARY_V2_VERSION, SecretaryV2Error } from './types.js';
import type { StoreContext } from './store.js';

const INBOX_CURSORS_FILE = 'inbox-cursors.json';
const MAX_READ_IDS = 100;

export interface InboxCursorEntry {
  lastReadTimeMs: number;
  readIds: Record<string, number>;
  bindingRevision: number;
  updatedAt: string;
}

export interface InboxCursorsFile {
  version: 1;
  secretaryAppId: string;
  ownerUnionId: string;
  baseline?: { revision: number; sinceMs: number };
  cursors: Record<string, InboxCursorEntry>;
}

export function inboxCursorsPath(ctx: StoreContext): string {
  return join(boardDirFor(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId), INBOX_CURSORS_FILE);
}

export function inboxScopeKey(chatId: string, topicId?: string): string {
  return topicId ? `${chatId}#${topicId}` : chatId;
}

function emptyCursorsFile(ctx: StoreContext): InboxCursorsFile {
  return {
    version: SECRETARY_V2_VERSION,
    secretaryAppId: ctx.secretaryAppId,
    ownerUnionId: ctx.ownerUnionId,
    cursors: {},
  };
}

function validateCursorsFile(raw: unknown, ctx: StoreContext): InboxCursorsFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SecretaryV2Error('secretary_state_corrupt', 'inbox-cursors.json must be an object');
  }
  const obj = raw as Record<string, unknown>;
  if (
    obj.version !== SECRETARY_V2_VERSION
    || obj.secretaryAppId !== ctx.secretaryAppId
    || obj.ownerUnionId !== ctx.ownerUnionId
    || !obj.cursors
    || typeof obj.cursors !== 'object'
    || Array.isArray(obj.cursors)
  ) {
    throw new SecretaryV2Error('secretary_state_corrupt', 'inbox-cursors.json schema invalid');
  }
  const cursors: Record<string, InboxCursorEntry> = {};
  const baseline = obj.baseline as InboxCursorsFile['baseline'];
  if (baseline !== undefined && (!baseline || !Number.isSafeInteger(baseline.sinceMs) || baseline.sinceMs < 0
    || !Number.isSafeInteger(baseline.revision) || baseline.revision < 1)) {
    throw new SecretaryV2Error('secretary_state_corrupt', 'invalid inbox baseline');
  }
  for (const [key, entry] of Object.entries(obj.cursors as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new SecretaryV2Error('secretary_state_corrupt', `invalid inbox cursor entry for ${key}`);
    }
    const cursor = entry as InboxCursorEntry;
    if (!/^oc_[\w-]+(?:#om_[\w-]+)?$/.test(key) || !cursor.readIds || typeof cursor.readIds !== 'object'
      || Array.isArray(cursor.readIds) || Object.keys(cursor.readIds).length > MAX_READ_IDS
      || Object.values(cursor.readIds).some(time => !Number.isFinite(time) || time < 0)
      || !Number.isFinite(cursor.lastReadTimeMs) || !Number.isInteger(cursor.bindingRevision) || cursor.bindingRevision < 1
      || typeof cursor.updatedAt !== 'string') {
      throw new SecretaryV2Error('secretary_state_corrupt', 'invalid inbox read markers');
    }
    cursors[key] = cursor;
  }
  return {
    version: SECRETARY_V2_VERSION,
    secretaryAppId: ctx.secretaryAppId,
    ownerUnionId: ctx.ownerUnionId,
    baseline,
    cursors,
  };
}

export function loadInboxCursors(ctx: StoreContext): InboxCursorsFile {
  const raw = readJsonStrict<unknown>(inboxCursorsPath(ctx));
  if (raw === null) return emptyCursorsFile(ctx);
  const file = validateCursorsFile(raw, ctx);
  const binding = getBinding(ctx.dataDir, ctx.secretaryAppId);
  if (file.baseline?.revision !== binding?.revision) delete file.baseline;
  for (const [scope, cursor] of Object.entries(file.cursors)) {
    if (cursor.bindingRevision !== binding?.revision) delete file.cursors[scope];
  }
  return file;
}

export function ensureInboxBaseline(ctx: StoreContext, revision: number, nowMs = Date.now()): void {
  if (loadInboxCursors(ctx).baseline?.revision === revision) return;
  withDirLock(boardDirFor(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId), () => {
    const live = getBinding(ctx.dataDir, ctx.secretaryAppId);
    if (live?.status !== 'on' || live.revision !== revision || live.ownerUnionId !== ctx.ownerUnionId) {
      throw new SecretaryV2Error('secretary_turn_stale', 'inbox binding changed');
    }
    const file = loadInboxCursors(ctx);
    if (file.baseline) return;
    file.baseline = { revision, sinceMs: Object.keys(file.cursors).length ? 0 : nowMs };
    writeJsonAtomic(inboxCursorsPath(ctx), file, { mode: 0o600, fsyncParentDir: true });
  });
}

export function messageIdOf(message: any): string | undefined {
  const id = message?.message_id ?? message?.messageId;
  return typeof id === 'string' && id.trim() ? id.trim() : undefined;
}

export function messageTimeMsOf(message: any): number | undefined {
  const raw = message?.create_time ?? message?.createTime;
  const ms = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

export function isMessageDeleted(message: any): boolean {
  return message?.deleted === true || message?.is_recalled === true;
}

export function isMessageFromSelf(message: any, selfIds: ReadonlySet<string>): boolean {
  if (selfIds.size === 0) return false;
  const senderId = message?.sender?.id ?? message?.senderId;
  return typeof senderId === 'string' && selfIds.has(senderId);
}

function isMessageAfterCursor(message: any, cursor: InboxCursorEntry | undefined): boolean {
  const id = messageIdOf(message);
  return !!id && (!cursor || !Object.hasOwn(cursor.readIds, id));
}

/** True iff `message` is a reply inside a native thread (excluding the thread root itself). */
export function isNestedThreadReply(message: any): boolean {
  return Boolean(message?.thread_id && message?.root_id && message.root_id !== message.message_id);
}

export interface UnreadCountResult {
  totalUnread: number;
  mainUnread: number;
  topicUnreadByRoot: Map<string, number>;
  /** Per-topic unread count from a topic perspective (includes unread native thread roots). */
  topicScopeUnreadByRoot: Map<string, number>;
  /** True when the scan hit its message cap and every scanned message was still unread. */
  truncated: boolean;
  scannedCount: number;
  latestTimeMs?: number;
}

/**
 * Count unread messages in one chat scan using per-scope cursors:
 * - Main timeline (top-level, topic roots, ordinary quotes) compares against `cursors[chatId]`.
 * - Nested native thread replies compare against `cursors[chatId#rootId]`.
 * - `topicScopeUnreadByRoot` additionally includes unread native thread roots for topic-level views
 *   without double-counting them in group-level `totalUnread`.
 */
export function countUnreadMessages(
  messages: readonly any[],
  opts: {
    chatId: string;
    cursors: Record<string, InboxCursorEntry>;
    selfIds: ReadonlySet<string>;
    scanCap: number;
    sinceMs?: number;
  },
): UnreadCountResult {
  const mainCursor = opts.cursors[opts.chatId];
  let mainUnread = 0;
  let totalUnread = 0;
  let countedEligible = 0;
  let latestTimeMs: number | undefined;
  const topicUnreadByRoot = new Map<string, number>();
  const topicScopeUnreadByRoot = new Map<string, number>();

  for (const message of messages) {
    if (isMessageDeleted(message)) continue;
    const ms = messageTimeMsOf(message);
    if (ms !== undefined && (latestTimeMs === undefined || ms > latestTimeMs)) {
      latestTimeMs = ms;
    }
    if (isMessageFromSelf(message, opts.selfIds)) continue;
    const id = messageIdOf(message);
    if (!id || ms === undefined || ms < (opts.sinceMs ?? 0)) continue;
    countedEligible += 1;

    if (isNestedThreadReply(message)) {
      const rootId = String(message.root_id);
      const topicCursor = opts.cursors[inboxScopeKey(opts.chatId, rootId)];
      if (isMessageAfterCursor(message, topicCursor)) {
        totalUnread += 1;
        topicUnreadByRoot.set(rootId, (topicUnreadByRoot.get(rootId) ?? 0) + 1);
        topicScopeUnreadByRoot.set(rootId, (topicScopeUnreadByRoot.get(rootId) ?? 0) + 1);
      }
      continue;
    }

    // A native thread root is visible both on the main timeline and inside its
    // topic. Reading the topic records the root under `chat#rootId` only, so a
    // main-timeline count must treat that topic marker as read too; otherwise a
    // topic-only read leaves the root permanently counted as main unread.
    let readInTopic = false;
    let topicRootId: string | undefined;
    if (message.thread_id) {
      topicRootId = String(message.root_id || id);
      const topicCursor = opts.cursors[inboxScopeKey(opts.chatId, topicRootId)];
      readInTopic = !isMessageAfterCursor(message, topicCursor);
    }
    if (isMessageAfterCursor(message, mainCursor) && !readInTopic) {
      mainUnread += 1;
      totalUnread += 1;
      if (topicRootId) {
        topicScopeUnreadByRoot.set(topicRootId, (topicScopeUnreadByRoot.get(topicRootId) ?? 0) + 1);
      }
    }
  }

  const truncated = messages.length >= opts.scanCap && countedEligible > 0 && totalUnread >= countedEligible;
  return {
    totalUnread,
    mainUnread,
    topicUnreadByRoot,
    topicScopeUnreadByRoot,
    truncated,
    scannedCount: messages.length,
    ...(latestTimeMs !== undefined ? { latestTimeMs } : {}),
  };
}

export function advanceInboxCursor(
  ctx: StoreContext,
  input: { scopeKey: string; messages: readonly any[]; expectedBindingRevision: number; now?: Date | number },
): void {
  const boardDir = boardDirFor(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId);
  withDirLock(boardDir, () => {
    const live = getBinding(ctx.dataDir, ctx.secretaryAppId);
    if (live?.status !== 'on' || live.revision !== input.expectedBindingRevision || live.ownerUnionId !== ctx.ownerUnionId) return;
    const file = loadInboxCursors(ctx);
    const seen = new Map(Object.entries(file.cursors[input.scopeKey]?.readIds ?? {}));
    for (const message of input.messages) {
      const id = messageIdOf(message);
      const time = messageTimeMsOf(message);
      if (id && time !== undefined) seen.set(id, time);
    }
    if (!seen.size) return;
    const recent = [...seen].sort((left, right) => right[1] - left[1]).slice(0, MAX_READ_IDS);
    file.cursors[input.scopeKey] = {
      lastReadTimeMs: recent[0]![1], readIds: Object.fromEntries(recent),
      bindingRevision: input.expectedBindingRevision, updatedAt: formatBeijingIso(input.now ?? new Date()),
    };
    writeJsonAtomic(inboxCursorsPath(ctx), file, { mode: 0o600, fsyncParentDir: true });
  });
}
