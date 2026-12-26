import { getAllBots } from '../bot-registry.js';
import { withHardTimeout, type CredentialGrant } from '../platform/credential-grant-client.js';
import { getJson } from '../platform/platform-http.js';

/** Lark open IDs are scoped to the OAuth issuer. A hosted grant normally
 * belongs to the platform app, not the bot that received the group message.
 * Use only an unambiguous match on the full live roster of that same group.
 * This is a display mention, never an identity grant or routing decision. */
export async function resolveSignatureBot(
  appId: string, chatId: string, origin: string, grant: CredentialGrant,
  signal?: AbortSignal, get = getJson,
): Promise<{ name?: string; openId?: string; echoIds?: string[] }> {
  const bot = getAllBots().find(b => b.config.larkAppId === appId);
  const name = bot?.botName;
  const echoIds = [...new Set([appId, bot?.botOpenId].filter((id): id is string => !!id))];
  if (grant.variables.LARKSUITE_CLI_APP_ID === appId) return { name, openId: bot?.botOpenId, echoIds };
  if (!name || !chatId || !grant.grantedScopes?.includes('im:chat.members:read')) return { name };
  try {
    const url = origin + '/open-apis/im/v1/chats/' + encodeURIComponent(chatId) + '/members/bots?page_size=100';
    const { status, json } = await withHardTimeout(abort => get(url, {
      headers: { authorization: 'Bearer ' + grant.variables.LARKSUITE_CLI_USER_ACCESS_TOKEN },
      signal: abort, timeoutMs: 2000, maxResponseBytes: 256 * 1024,
    }), 2000, signal);
    const result = json as { code?: number; data?: { items?: { bot_name?: string; bot_id?: string }[]; has_more?: boolean; page_token?: string } };
    const data = result?.data;
    if (status !== 200 || result?.code !== 0 || data?.has_more || data?.page_token || !Array.isArray(data?.items)) return { name };
    const matches = data.items.filter(row => row?.bot_name === name);
    if (matches.length === 1 && typeof matches[0]?.bot_id === 'string') return { name, openId: matches[0].bot_id, echoIds };
  } catch { /* Optional decoration must not prevent or replay delivery. */ }
  return { name };
}
