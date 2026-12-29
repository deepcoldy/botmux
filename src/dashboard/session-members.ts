import type { IncomingMessage, ServerResponse } from 'node:http';
import { isSchedulePrivateSessionChatId } from '../core/types.js';
import {
  getUserProfile,
  listChatBotMembers,
  listChatUserMembers,
  type ChatBotMember,
  type ChatUserMember,
} from '../im/lark/client.js';
import type { SessionHistorySelfIdentity } from './session-history-identity.js';
import type { SessionHistorySessionRecord } from './session-history-structured.js';

/** A deliberately small public projection: never serialize a registry member verbatim. */
export interface SessionMember {
  kind: 'user' | 'bot';
  name: string;
  openId?: string;
  userId?: string;
  unionId?: string;
  avatarUrl?: string;
  botAppId?: string;
}

export interface SessionMembersSessionRecord extends SessionHistorySessionRecord {
  chatType?: 'group' | 'p2p';
  chatDisplayName?: string;
  creatorOpenId?: string;
}

export interface SessionMembersRouteDeps {
  findSessionRecord(sessionId: string): SessionMembersSessionRecord | undefined;
  resolveAppId(session: SessionMembersSessionRecord): string | undefined;
  isTransportEnabled(session: SessionMembersSessionRecord, appId: string): boolean;
  getSelfIdentity(appId: string): SessionHistorySelfIdentity | undefined;
  listChatUserMembers?: typeof listChatUserMembers;
  listChatBotMembers?: typeof listChatBotMembers;
  getUserProfile?: typeof getUserProfile;
}

interface RemoteRoster {
  members: SessionMember[];
  /** At least one live Feishu roster leg could not be read completely. */
  degraded: boolean;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_QUERY_LENGTH = 200;
const ROSTER_CACHE_TTL_MS = 15_000;
const DEGRADED_ROSTER_CACHE_TTL_MS = 2_000;
const ROSTER_CACHE_MAX_ENTRIES = 64;
const rosterCache = new Map<string, { expiresAt: number; value: Promise<RemoteRoster> }>();

function cleanId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const id = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/.test(id) ? id : undefined;
}

function cleanOpenId(value: unknown): string | undefined {
  const id = cleanId(value);
  return id && id.startsWith('ou_') ? id : undefined;
}

function cleanName(value: unknown, fallback: string): string {
  const name = typeof value === 'string' ? value.trim() : '';
  return (name || fallback).slice(0, 200);
}

function cleanAvatar(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? value : undefined;
  } catch {
    return undefined;
  }
}

function userMember(member: ChatUserMember): SessionMember | undefined {
  const openId = cleanOpenId(member?.openId);
  if (!openId) return undefined;
  return { kind: 'user', name: cleanName(member?.name, openId), openId };
}

function botMember(member: ChatBotMember): SessionMember | undefined {
  // A configured bot learned only through its self-reported id is not a reliable
  // @ target in this observer app. Keep the selector honest rather than handing
  // the platform an open_id that Feishu will reject.
  if (member?.mentionable !== true) return undefined;
  const openId = cleanOpenId(member?.openId);
  const botAppId = cleanId(member?.larkAppId);
  if (!openId && !botAppId) return undefined;
  const fallback = botAppId ?? openId!;
  return {
    kind: 'bot',
    name: cleanName(member?.displayName || member?.name, fallback),
    ...(openId ? { openId } : {}),
    ...(botAppId ? { botAppId } : {}),
  };
}

function memberKeys(member: SessionMember): string[] {
  return [
    member.openId ? `${member.kind}:open:${member.openId}` : '',
    member.userId ? `${member.kind}:user:${member.userId}` : '',
    member.unionId ? `${member.kind}:union:${member.unionId}` : '',
    member.kind === 'bot' && member.botAppId ? `bot:app:${member.botAppId}` : '',
  ].filter(Boolean);
}

/** Merge by every stable alias while retaining the first (live roster) projection. */
function dedupeMembers(candidates: readonly SessionMember[]): SessionMember[] {
  const out: SessionMember[] = [];
  const byAlias = new Map<string, number>();
  for (const candidate of candidates) {
    const keys = memberKeys(candidate);
    if (keys.length === 0) continue;
    const existingIndex = keys.map(key => byAlias.get(key)).find(index => index !== undefined);
    if (existingIndex === undefined) {
      const index = out.push(candidate) - 1;
      for (const key of keys) byAlias.set(key, index);
      continue;
    }
    const existing = out[existingIndex]!;
    const merged: SessionMember = {
      ...candidate,
      ...existing,
      name: existing.name || candidate.name,
    };
    out[existingIndex] = merged;
    for (const key of new Set([...memberKeys(existing), ...keys])) byAlias.set(key, existingIndex);
  }
  return out.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'user' ? -1 : 1;
    const an = a.name.toLowerCase();
    const bn = b.name.toLowerCase();
    if (an < bn) return -1;
    if (an > bn) return 1;
    return (a.openId ?? a.botAppId ?? '').localeCompare(b.openId ?? b.botAppId ?? '');
  });
}

async function loadRemoteRoster(appId: string, chatId: string, deps: SessionMembersRouteDeps): Promise<RemoteRoster> {
  const fetchUsers = deps.listChatUserMembers ?? listChatUserMembers;
  const fetchBots = deps.listChatBotMembers ?? listChatBotMembers;
  const [users, bots] = await Promise.all([
    Promise.resolve().then(() => fetchUsers(appId, chatId)).then(
      value => ({ ok: true as const, value }),
      () => ({ ok: false as const, value: [] as ChatUserMember[] }),
    ),
    Promise.resolve().then(() => fetchBots(appId, chatId, { cache: true })).then(
      value => ({ ok: true as const, value }),
      () => ({ ok: false as const, value: [] as ChatBotMember[] }),
    ),
  ]);
  return {
    members: dedupeMembers([
      ...users.value.map(userMember).filter((member): member is SessionMember => Boolean(member)),
      ...bots.value.map(botMember).filter((member): member is SessionMember => Boolean(member)),
    ]),
    degraded: !users.ok || !bots.ok,
  };
}

/**
 * Query keystrokes and adjacent pages share only the remote roster, never the
 * session-owner fallback. Custom-injected readers bypass this process cache so
 * isolated handlers/tests cannot observe one another's fixtures.
 */
function readRemoteRoster(appId: string, chatId: string, deps: SessionMembersRouteDeps): Promise<RemoteRoster> {
  if (deps.listChatUserMembers || deps.listChatBotMembers) return loadRemoteRoster(appId, chatId, deps);
  const key = `${appId}:${chatId}`;
  const now = Date.now();
  const cached = rosterCache.get(key);
  if (cached && cached.expiresAt > now) return cached.value;
  const value = loadRemoteRoster(appId, chatId, deps);
  const entry = { expiresAt: now + ROSTER_CACHE_TTL_MS, value };
  rosterCache.delete(key);
  rosterCache.set(key, entry);
  while (rosterCache.size > ROSTER_CACHE_MAX_ENTRIES) {
    const oldest = rosterCache.keys().next().value;
    if (oldest === undefined) break;
    rosterCache.delete(oldest);
  }
  void value.then(roster => {
    entry.expiresAt = Date.now() + (roster.degraded ? DEGRADED_ROSTER_CACHE_TTL_MS : ROSTER_CACHE_TTL_MS);
  }, () => {
    if (rosterCache.get(key) === entry) rosterCache.delete(key);
  });
  return value;
}

function encodePageToken(offset: number): string {
  return Buffer.from(JSON.stringify({ v: 1, offset }), 'utf8').toString('base64url');
}

function decodePageToken(raw: string | null): number | undefined {
  if (raw === null || raw === '') return 0;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { v?: unknown; offset?: unknown };
    return parsed.v === 1 && Number.isSafeInteger(parsed.offset) && (parsed.offset as number) >= 0
      ? parsed.offset as number
      : undefined;
  } catch {
    return undefined;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

/** `GET /api/sessions/:sessionId/members?q=&limit=&pageToken=` */
export async function handleSessionMembersGet(
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
  deps: SessionMembersRouteDeps,
): Promise<void> {
  const session = deps.findSessionRecord(sessionId);
  if (!session) return sendJson(res, 404, { ok: false, error: 'session_not_found' });
  const appId = deps.resolveAppId(session);
  if (!appId) return sendJson(res, 422, { ok: false, error: 'no_lark_app' });

  const url = new URL(req.url ?? '/', 'http://localhost');
  const rawLimit = url.searchParams.get('limit');
  if (rawLimit !== null && !/^\d+$/.test(rawLimit)) {
    return sendJson(res, 400, { ok: false, error: 'invalid_limit' });
  }
  const limit = rawLimit === null ? DEFAULT_LIMIT : Number(rawLimit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    return sendJson(res, 400, { ok: false, error: 'invalid_limit' });
  }
  const offset = decodePageToken(url.searchParams.get('pageToken'));
  if (offset === undefined) return sendJson(res, 400, { ok: false, error: 'invalid_page_token' });
  const q = (url.searchParams.get('q') ?? '').trim();
  if (q.length > MAX_QUERY_LENGTH) return sendJson(res, 400, { ok: false, error: 'invalid_query' });

  // The Dashboard applies the same host-only boundary as /history. The marker
  // also covers a stale aggregate row whose chatId no longer identifies this
  // synthetic private schedule chat.
  if (isSchedulePrivateSessionChatId(session.chatId)) {
    return sendJson(res, 200, {
      ok: true,
      source: 'local',
      members: [],
      total: 0,
      hasMore: false,
    });
  }

  const self = deps.getSelfIdentity(appId);
  const selfOpenId = cleanOpenId(self?.botOpenId);
  const selfAppId = cleanId(appId);
  const ownerOpenId = cleanOpenId(session.ownerOpenId ?? session.creatorOpenId);
  const candidates: SessionMember[] = [];
  let degraded = false;
  let hint: string | undefined;

  let transportEnabled = false;
  try {
    transportEnabled = deps.isTransportEnabled(session, appId);
  } catch {
    transportEnabled = false;
  }
  if (session.chatType === 'p2p') {
    // Feishu has no group roster to enumerate for a DM; the two participants
    // below are the complete, useful @ candidate set.
  } else if (!transportEnabled) {
    hint = 'no_feishu_transport';
  } else {
    const remote = await readRemoteRoster(appId, session.chatId, deps);
    candidates.push(...remote.members);
    degraded = remote.degraded;
  }

  if (selfAppId || selfOpenId) {
    candidates.push({
      kind: 'bot',
      name: cleanName(self?.botName, selfAppId ?? selfOpenId!),
      ...(selfOpenId ? { openId: selfOpenId } : {}),
      ...(selfAppId ? { botAppId: selfAppId } : {}),
      ...(cleanAvatar(self?.botAvatarUrl) ? { avatarUrl: cleanAvatar(self?.botAvatarUrl) } : {}),
    });
  }

  if (ownerOpenId && !candidates.some(member => member.kind === 'user' && member.openId === ownerOpenId)) {
    const fetchProfile = deps.getUserProfile ?? getUserProfile;
    const profile = await Promise.resolve()
      .then(() => fetchProfile(appId, ownerOpenId))
      .catch(() => null);
    const fallbackName = session.chatType === 'p2p' ? session.chatDisplayName : undefined;
    candidates.push({
      kind: 'user',
      name: cleanName(profile?.name ?? fallbackName, ownerOpenId),
      openId: ownerOpenId,
      ...(cleanAvatar(profile?.avatarUrl) ? { avatarUrl: cleanAvatar(profile?.avatarUrl) } : {}),
    });
  }

  const needle = q.toLowerCase();
  const filtered = dedupeMembers(candidates).filter(member => !needle || [
    member.name, member.openId, member.userId, member.unionId, member.botAppId,
  ].some(value => value?.toLowerCase().includes(needle)));
  const members = filtered.slice(offset, offset + limit);
  const nextOffset = offset + members.length;
  const hasMore = nextOffset < filtered.length;
  sendJson(res, 200, {
    ok: true,
    members,
    total: filtered.length,
    hasMore,
    ...(hasMore ? { nextPageToken: encodePageToken(nextOffset) } : {}),
    ...(degraded ? { degraded: true } : {}),
    ...(hint ? { hint } : {}),
  });
}
