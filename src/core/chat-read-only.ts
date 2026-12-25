import {
  getChatReadOnlyMetadata,
  listChatUserMembersPage,
  type ChatReadOnlyMetadata,
  type ChatUserMember,
} from '../im/lark/client.js';

export interface ChatReadOnlyInfoOptions {
  memberLimit?: number;
  pageToken?: string;
}

export interface ChatReadOnlyInfo extends ChatReadOnlyMetadata {
  chatId: string;
  members: ChatUserMember[];
  nextPageToken?: string;
}

interface ChatReadOnlyDeps {
  getMetadata: (appId: string, chatId: string) => Promise<ChatReadOnlyMetadata>;
  listMembers: (appId: string, chatId: string, options: { limit: number; pageToken?: string }) => Promise<{
    members: ChatUserMember[];
    nextPageToken?: string;
  }>;
}

const defaultDeps: ChatReadOnlyDeps = {
  getMetadata: getChatReadOnlyMetadata,
  listMembers: listChatUserMembersPage,
};

interface MemberCursor {
  version: 1;
  appId: string;
  chatId: string;
  providerToken: string;
}

function encodeCursor(appId: string, chatId: string, providerToken: string): string {
  const cursor: MemberCursor = { version: 1, appId, chatId, providerToken };
  return `bm1.${Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')}`;
}

function decodeCursor(raw: string, appId: string, chatId: string): string {
  if (!raw.startsWith('bm1.') || raw.length > 4096) throw new Error('invalid_member_page_token');
  let cursor: unknown;
  try { cursor = JSON.parse(Buffer.from(raw.slice(4), 'base64url').toString('utf8')); }
  catch { throw new Error('invalid_member_page_token'); }
  if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) throw new Error('invalid_member_page_token');
  const value = cursor as Partial<MemberCursor>;
  if (value.version !== 1 || value.appId !== appId || value.chatId !== chatId
    || typeof value.providerToken !== 'string' || !value.providerToken || value.providerToken.length > 2048) {
    throw new Error('member_page_token_chat_mismatch');
  }
  return value.providerToken;
}

/** One strict metadata read plus at most one member page. Cursors are bound to
 * the host-selected app/chat so a cursor minted elsewhere cannot be replayed. */
export async function readCurrentChatReadOnlyInfo(
  appId: string,
  chatId: string,
  options: ChatReadOnlyInfoOptions = {},
  deps: ChatReadOnlyDeps = defaultDeps,
): Promise<ChatReadOnlyInfo> {
  const requested = options.memberLimit ?? 50;
  if (!Number.isInteger(requested) || requested < 1) throw new Error('invalid_member_limit');
  const memberLimit = Math.min(requested, 100);
  const providerToken = options.pageToken === undefined ? undefined : decodeCursor(options.pageToken, appId, chatId);
  const [metadata, page] = await Promise.all([
    deps.getMetadata(appId, chatId),
    deps.listMembers(appId, chatId, { limit: memberLimit, ...(providerToken ? { pageToken: providerToken } : {}) }),
  ]);
  return {
    ...metadata,
    chatId,
    members: page.members,
    ...(page.nextPageToken ? { nextPageToken: encodeCursor(appId, chatId, page.nextPageToken) } : {}),
  };
}
