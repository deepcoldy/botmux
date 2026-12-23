/**
 * Session-group registry — the authoritative "is this chat a session group?"
 * lookup for p2pMode='group'.
 *
 * A session group is a disposable 1-user+1-bot chat auto-created to host ONE
 * DM-born conversation (see docs: p2pMode=group). It is deliberately typed
 * apart from workspace groups: per-chat features (oncall UI, /reply-mode,
 * dashboard group management) consult this registry to exclude or specialize
 * session groups WITHOUT string-matching on chat names.
 *
 * Registry answers three questions:
 *   1. isSessionGroup(chatId)      — typing / feature gating
 *   2. lastSessionId for a chatId  — the group's current chat-scope resident
 *      (what /dismiss and AI titling act on). Closing does NOT auto-resume: a
 *      later message starts a fresh session, which becomes the resident once
 *      it wins registration; any successful resume re-points it.
 *   3. ownerOpenId                 — the DM user the group was born for.
 *   4. origin* provenance          — WHICH authorization source birthed the group,
 *      including the source DM chat id. For chat/global grants the dispatcher
 *      rechecks both current grants against that source on every message and
 *      applies the shared current precedence; it does not freeze the birth-time
 *      quota key for the group's whole life (see event-dispatcher).
 *
 * File layout mirrors session-store / chat-first-seen-store: one file per bot
 * at `${config.session.dataDir}/session-groups-${appId}.json`, written
 * atomically via tmp + rename. One daemon process serves one bot, so the
 * per-appId singleton pattern applies.
 */
import { readFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { config } from '../config.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { logger } from '../utils/logger.js';

export interface SessionGroupEntry {
  /** The DM user this group was born for (open_id in the bot's app scope). */
  ownerOpenId: string;
  /** The group's chat-scope resident session (the last one created or resumed here). */
  lastSessionId: string;
  /** Epoch ms the group was created. */
  createdAt: number;
  /** Epoch ms of the last observed activity (birth, resume, new session). */
  lastActiveAt: number;
  /**
   * Provenance of the authorization that birthed this group — the DM-side
   * `evaluateTalk` verdict, captured at birth.
   *
   * A session group is minted for ONE user off ONE authorization source. For
   * chat/global grants, every later message rechecks both grants on the source
   * DM and applies the same current precedence as ordinary chats, rather than
   * re-judging against the brand-new chat id (which no chatGrant, quota counter
   * or expiry has ever seen), or freezing a stale birth-time quota key. Without
   * this source binding, the auto-written oncall binding — created only to carry
   * the working dir — became the group's talk source: unmetered (the oncall leg
   * never attaches a quotaKey), and `restrictGrantCommands` silently defeated
   * because the reason was no longer `chatGrant`/`globalGrant`. (Historically it
   * was ALSO a fresh per-group allowance whenever `messageQuota.defaultLimit`
   * was set; oncall no longer reads that field — see event-dispatcher's oncallTalk.)
   *
   * Typed as a plain string (not `TalkReason`) on purpose: importing the type
   * from `im/lark/event-dispatcher` would close an import cycle, since the
   * dispatcher reads this registry.
   */
  originReason?: string;
  /** Birth-time quotaKey snapshot. For chat/global provenance the dispatcher
   *  recomputes the current key from originChatId + sender on every message. */
  originQuotaKey?: string;
  /** Chat the source authorization lives on (the DM). Revoke / expiry cleanup
   *  must target it — the session group itself holds no grant record. */
  originChatId?: string;
  /** True once the async AI title has been applied to the chat name. */
  titled?: boolean;
  /** Published Agent title awaiting application; bound to the resident session. */
  pendingNativeTitle?: { sessionId: string; title: string; source: 'native' | 'session'; sourceTitle: string };
  /** Original placeholder, advanced only by confirmed automatic renames. */
  autoTitleBaseName?: string;
  /** Actual automatic feed group joined by this chat, scoped to ownerOpenId. */
  feedGroupId?: string;
  /** Failed scheduling rounds (each round contains the service's bounded
   * in-call retry). Persisted so later messages cannot spawn unbounded CLIs. */
  titleAttempts?: number;
  /** Earliest epoch-ms at which another healing round may start. */
  titleRetryAt?: number;
}

let entries: Map<string, SessionGroupEntry> = new Map();
let loaded = false;
let currentAppId: string | undefined;

export function initSessionGroups(appId: string): void {
  currentAppId = appId;
  loaded = false;
  entries = new Map();
}

function getFilePath(): string {
  if (!currentAppId) throw new Error('session-groups-store not initialised (call initSessionGroups(appId) first)');
  return join(config.session.dataDir, `session-groups-${currentAppId}.json`);
}

function ensureDir(): void {
  const dir = dirname(getFilePath());
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

function load(): void {
  if (loaded) return;
  ensureDir();
  const fp = getFilePath();
  if (existsSync(fp)) {
    try {
      const data = JSON.parse(readFileSync(fp, 'utf-8')) as Record<string, SessionGroupEntry>;
      entries = new Map(Object.entries(data).filter(([, v]) =>
        v && typeof v.ownerOpenId === 'string' && typeof v.lastSessionId === 'string'));
    } catch (err) {
      logger.error(`[session-groups] failed to load ${fp}: ${err}`);
      entries = new Map();
    }
  }
  loaded = true;
}

function persist(): void {
  ensureDir();
  const fp = getFilePath();
  try {
    atomicWriteFileSync(fp, `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`, { mode: 0o600 });
  } catch (err) {
    logger.error(`[session-groups] failed to persist ${fp}: ${err}`);
  }
}

/** Register a freshly-born session group (or overwrite after a re-birth). */
export function registerSessionGroup(chatId: string, entry: Omit<SessionGroupEntry, 'createdAt' | 'lastActiveAt'> & { createdAt?: number }): void {
  load();
  const now = Date.now();
  entries.set(chatId, {
    ownerOpenId: entry.ownerOpenId,
    lastSessionId: entry.lastSessionId,
    createdAt: entry.createdAt ?? now,
    lastActiveAt: now,
    originReason: entry.originReason,
    originQuotaKey: entry.originQuotaKey,
    originChatId: entry.originChatId,
    titled: entry.titled,
    pendingNativeTitle: entry.pendingNativeTitle,
    autoTitleBaseName: entry.autoTitleBaseName,
    feedGroupId: entry.feedGroupId,
    titleAttempts: entry.titleAttempts,
    titleRetryAt: entry.titleRetryAt,
  });
  persist();
}

/** Typing check — the ONLY sanctioned way to tell a session group apart. */
export function isSessionGroup(chatId: string): boolean {
  if (!currentAppId) return false;
  load();
  return entries.has(chatId);
}

export function getSessionGroup(chatId: string): SessionGroupEntry | undefined {
  if (!currentAppId) return undefined;
  load();
  return entries.get(chatId);
}

/** 群组管理页「会话群」视图要的摘要：排序、状态和「查看会话」入口。 */
export interface SessionGroupBoardMeta {
  createdAt: number;
  /** 注册表时间与当前会话最后一条消息里较新的那个——注册表只在建群 / 恢复 / 换新会话时更新，
   *  会话里每来一条消息只会推进会话自己的 lastMessageAt。 */
  lastActiveAt: number;
  sessionId?: string;
  sessionStatus?: 'active' | 'closed';
}

export function sessionGroupBoardMeta(
  entry: SessionGroupEntry,
  session?: { status?: string; lastMessageAt?: string } | null,
): SessionGroupBoardMeta {
  const sessionActiveAt = session?.lastMessageAt ? Date.parse(session.lastMessageAt) : NaN;
  const status = session?.status === 'active' || session?.status === 'closed' ? session.status : undefined;
  return {
    createdAt: entry.createdAt,
    lastActiveAt: Number.isFinite(sessionActiveAt) ? Math.max(entry.lastActiveAt, sessionActiveAt) : entry.lastActiveAt,
    ...(entry.lastSessionId ? { sessionId: entry.lastSessionId } : {}),
    ...(status ? { sessionStatus: status } : {}),
  };
}

/** Remember the automatic group only for the user who owns this session group. */
export function setSessionGroupFeedGroup(chatId: string, ownerOpenId: string, feedGroupId: string): void {
  const entry = getSessionGroup(chatId);
  if (!entry || entry.ownerOpenId !== ownerOpenId || entry.feedGroupId === feedGroupId) return;
  entry.feedGroupId = feedGroupId;
  persist();
}

/** Point the registry at the session currently living in this group. */
export function touchSessionGroup(chatId: string, lastSessionId?: string): void {
  load();
  const cur = entries.get(chatId);
  if (!cur) return;
  if (lastSessionId) {
    if (lastSessionId !== cur.lastSessionId && cur.pendingNativeTitle) {
      cur.pendingNativeTitle = undefined;
      cur.titleAttempts = undefined;
      cur.titleRetryAt = undefined;
    }
    cur.lastSessionId = lastSessionId;
  }
  cur.lastActiveAt = Date.now();
  persist();
}

/** Mark the async AI title as applied (idempotent). */
export function markSessionGroupTitled(chatId: string): void {
  load();
  const cur = entries.get(chatId);
  if (!cur || cur.titled) return;
  cur.titled = true;
  cur.pendingNativeTitle = undefined;
  cur.titleRetryAt = undefined;
  persist();
}

/** Persist one generated title for the current resident without resetting duplicate-event backoff. */
export function rememberSessionGroupNativeTitle(
  chatId: string,
  candidate: NonNullable<SessionGroupEntry['pendingNativeTitle']>,
): boolean {
  const cur = getSessionGroup(chatId);
  if (!cur || cur.titled || cur.lastSessionId !== candidate.sessionId || !candidate.title.trim()) return false;
  if (cur.pendingNativeTitle?.sessionId === candidate.sessionId
    && cur.pendingNativeTitle.source === candidate.source
    && cur.pendingNativeTitle.sourceTitle === candidate.sourceTitle) return true;
  cur.pendingNativeTitle = candidate;
  // Old one-shot failures must not prevent the first generated title from being applied.
  cur.titleAttempts = undefined;
  cur.titleRetryAt = undefined;
  persist();
  return true;
}

/** Advance only the automatic name that this process actually replaced, including a stale request's success. */
export function recordSessionGroupAutoName(chatId: string, previousName: string, newName: string): void {
  const cur = getSessionGroup(chatId);
  if (!cur || cur.autoTitleBaseName !== previousName) return;
  cur.autoTitleBaseName = newName;
  persist();
}

/** Record a failed title round and its next backoff boundary. */
export function markSessionGroupTitleFailed(chatId: string, failedAt = Date.now()): SessionGroupEntry | undefined {
  load();
  const cur = entries.get(chatId);
  if (!cur || cur.titled) return cur;
  const attempts = (cur.titleAttempts ?? 0) + 1;
  cur.titleAttempts = attempts;
  // 30s, 2m, then 10m. Three rounds is the lifetime cap.
  const backoff = attempts === 1 ? 30_000 : attempts === 2 ? 120_000 : 600_000;
  cur.titleRetryAt = failedAt + backoff;
  persist();
  return cur;
}

/** Remove a registry entry (group disbanded / bot removed / gc). */
export function removeSessionGroup(chatId: string): void {
  load();
  if (entries.delete(chatId)) persist();
}
