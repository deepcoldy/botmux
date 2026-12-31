export const STEWARD_MESSAGE_LIMIT_DEFAULT = 50;
export const STEWARD_MESSAGE_LIMIT_MAX = 100;
export const STEWARD_MESSAGES_MAX_BYTES = 512 * 1024;
export const STEWARD_SESSION_LIMIT_MAX = 500;
/**
 * The snapshot matches board links against the whole enumerated session set:
 * the 500-row page is only the interactive `steward sessions` display cap.
 * Snapshot output and message/PR reads are bounded separately, so indexing
 * every row adds no extra remote read and never grows the emitted document.
 */
export const STEWARD_SESSION_INDEX_LIMIT = Number.POSITIVE_INFINITY;
const MESSAGE_CONTENT_MAX_BYTES = 64 * 1024;
const BOT_APP_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export interface StewardSessionSummary {
  sessionId: string;
  botAppId: string;
  botName?: string;
  machineId?: string;
  machineName?: string;
  chatId: string;
  chatName?: string;
  threadId?: string;
  rootMessageId?: string;
  status: string;
  lastActivityAt?: number;
  title?: string;
  scope?: string;
  cliId?: string;
}

export interface StewardSessionMessage {
  messageId: string;
  rootId?: string;
  threadId?: string;
  parentId?: string;
  senderId?: string;
  senderType?: string;
  senderName?: string;
  msgType: string;
  createTime?: number;
  content: string;
  protectedRedacted?: boolean;
  contentTruncated?: boolean;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(value: unknown, max = 512): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, max) : undefined;
}

function epochMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && value) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric >= 0) return numeric;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

/** A deliberately small, credential-free session projection shared by local,
 * remote and Dashboard-originated rows. Local paths and raw reply targets are
 * intentionally not part of this interface. */
export function projectStewardSession(value: unknown): StewardSessionSummary | undefined {
  const row = record(value);
  const sessionId = text(row?.sessionId, 256);
  const botAppId = text(row?.botAppId, 128) ?? text(row?.larkAppId, 128);
  const chatId = text(row?.chatId, 256);
  if (!row || !sessionId || !botAppId || !BOT_APP_ID_RE.test(botAppId) || !chatId) return undefined;
  const lastActivityAt = epochMs(row.lastActivityAt) ?? epochMs(row.lastMessageAt) ?? epochMs(row.closedAt);
  return {
    sessionId,
    botAppId,
    ...(text(row.botName, 160) ? { botName: text(row.botName, 160) } : {}),
    ...(text(row.machineId, 200) ? { machineId: text(row.machineId, 200) } : {}),
    ...(text(row.machineName, 160) ? { machineName: text(row.machineName, 160) } : {}),
    chatId,
    ...(text(row.chatName ?? row.chatDisplayName, 300) ? { chatName: text(row.chatName ?? row.chatDisplayName, 300) } : {}),
    ...(text(row.threadId ?? row.larkThreadId, 200) ? { threadId: text(row.threadId ?? row.larkThreadId, 200) } : {}),
    ...(text(row.rootMessageId, 200) ? { rootMessageId: text(row.rootMessageId, 200) } : {}),
    status: text(row.status, 64) ?? 'unknown',
    ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
    ...(text(row.title, 500) ? { title: text(row.title, 500) } : {}),
    ...(text(row.scope, 32) ? { scope: text(row.scope, 32) } : {}),
    ...(text(row.cliId, 80) ? { cliId: text(row.cliId, 80) } : {}),
  };
}

export interface StewardSessionPage {
  sessions: StewardSessionSummary[];
  /** True when more matching sessions exist than the requested limit returned. */
  truncated: boolean;
}

export function queryStewardSessions(
  values: readonly unknown[],
  filter: { botAppId?: string; statuses?: ReadonlySet<string>; query?: string } = {},
  limit: number = STEWARD_SESSION_LIMIT_MAX,
): StewardSessionPage {
  const query = filter.query?.trim().toLowerCase();
  const rows = values.map(projectStewardSession).filter((row): row is StewardSessionSummary => !!row)
    .filter(row => (!filter.botAppId || row.botAppId === filter.botAppId)
      && (!filter.statuses?.size || filter.statuses.has(row.status))
      && (!query || [row.sessionId, row.botAppId, row.botName, row.chatId, row.chatName, row.title]
        .some(value => value?.toLowerCase().includes(query))));
  const byIdentity = new Map<string, StewardSessionSummary>();
  for (const row of rows) byIdentity.set(`${row.machineId ?? ''}\0${row.sessionId}`, row);
  const all = [...byIdentity.values()]
    .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) || a.sessionId.localeCompare(b.sessionId));
  const capped = Number.isFinite(limit) && limit >= 0 ? all.slice(0, limit) : all;
  return { sessions: capped, truncated: capped.length < all.length };
}

export function normalizeStewardMessageLimit(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return STEWARD_MESSAGE_LIMIT_DEFAULT;
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(value) && value >= 1 && value <= STEWARD_MESSAGE_LIMIT_MAX ? value : undefined;
}

function utf8Prefix(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(value.slice(0, mid), 'utf8') <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return value.slice(0, low);
}

function projectMessage(value: unknown): StewardSessionMessage | undefined {
  const row = record(value);
  const messageId = text(row?.messageId, 256);
  if (!row || !messageId) return undefined;
  const rawContent = typeof row.content === 'string'
    ? row.content
    : typeof row.preview === 'string' ? row.preview : '';
  const clipped = utf8Prefix(rawContent, MESSAGE_CONTENT_MAX_BYTES);
  const createTime = epochMs(row.createTime ?? row.create_time);
  return {
    messageId,
    ...(text(row.rootId, 200) ? { rootId: text(row.rootId, 200) } : {}),
    ...(text(row.threadId, 200) ? { threadId: text(row.threadId, 200) } : {}),
    ...(text(row.parentId, 200) ? { parentId: text(row.parentId, 200) } : {}),
    ...(text(row.senderId, 200) ? { senderId: text(row.senderId, 200) } : {}),
    ...(text(row.senderType, 64) ? { senderType: text(row.senderType, 64) } : {}),
    ...(text(row.senderName, 200) ? { senderName: text(row.senderName, 200) } : {}),
    msgType: text(row.msgType ?? row.msg_type, 64) ?? 'unknown',
    ...(createTime !== undefined ? { createTime } : {}),
    content: clipped,
    ...(row.protectedRedacted === true ? { protectedRedacted: true } : {}),
    ...(clipped !== rawContent || row.contentTruncated === true ? { contentTruncated: true } : {}),
  };
}

/** Convert the existing structured /history response into the bounded Steward
 * wire shape. Raw cards, resource keys, reactions and process metadata never
 * cross this boundary. If the byte budget is reached, oldest rows are dropped. */
export function projectStewardMessagesDocument(
  body: unknown,
  identity: { sessionId: string; botAppId?: string; machineId?: string; limit?: number } ,
): { ok: true; sessionId: string; botAppId?: string; machineId?: string; source?: string; scope?: string; messages: StewardSessionMessage[]; total: number; hasMore: boolean; truncated?: boolean } {
  const rec = record(body);
  const rawMessages = Array.isArray(rec?.messages) ? rec.messages : [];
  const limit = identity.limit ?? STEWARD_MESSAGE_LIMIT_DEFAULT;
  const messages = rawMessages.map(projectMessage).filter((row): row is StewardSessionMessage => !!row).slice(-limit);
  const hasMore = rec?.hasMore === true || rawMessages.length > messages.length;
  const source = text(rec?.source, 32);
  const scope = text(rec?.scope, 32);
  const sessionId = text(identity.sessionId, 256) ?? '';
  const rawBotAppId = text(identity.botAppId, 256);
  const botAppId = rawBotAppId && BOT_APP_ID_RE.test(rawBotAppId) ? rawBotAppId : undefined;
  const machineId = text(identity.machineId, 200);
  const result = {
    ok: true as const,
    sessionId,
    ...(botAppId ? { botAppId } : {}),
    ...(machineId ? { machineId } : {}),
    ...(source ? { source } : {}),
    ...(scope ? { scope } : {}),
    messages,
    total: messages.length,
    hasMore,
  };
  let dropped = 0;
  while (result.messages.length > 0 && Buffer.byteLength(JSON.stringify(result), 'utf8') > STEWARD_MESSAGES_MAX_BYTES) {
    result.messages.shift();
    dropped++;
  }
  result.total = result.messages.length;
  result.hasMore = result.hasMore || dropped > 0;
  const contentTruncated = result.messages.some(message => message.contentTruncated);
  return {
    ...result,
    ...(dropped > 0 || contentTruncated ? { truncated: true } : {}),
  };
}
