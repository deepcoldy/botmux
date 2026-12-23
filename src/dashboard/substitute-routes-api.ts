import type { IncomingMessage, ServerResponse } from 'node:http';
import { createDetachedLarkClient, type BotConfig } from '../bot-registry.js';
import { larkGet } from '../im/lark/lark-get.js';
import { chatAppLink, normalizeBrand } from '../im/lark/lark-hosts.js';
import { parseApiMessage } from '../im/lark/message-parser.js';
import { ProtectedResultStore } from '../services/protected-result-store.js';
import { getSubstituteRoute, listSubstituteRoutes, type SubstituteRouteStatus } from '../services/substitute-route-audit.js';
import { jsonRes } from './http.js';

const statuses: readonly SubstituteRouteStatus[] = ['ignored', 'passed', 'opened', 'answered'];

type RouteAuditBot = Pick<BotConfig,
  'larkAppId' | 'larkAppSecret' | 'brand' | 'clientAssertion' | 'openApiBaseUrl' | 'larkTransport'
>;

export function canUseSubstituteRouteBot(bot: RouteAuditBot & Pick<BotConfig, 'apiOnly'>): boolean {
  if (bot.apiOnly === true) return false;
  if (bot.larkTransport?.mode === 'hosted') return !!bot.larkTransport.credentialRef;
  return !!bot.larkAppSecret || !!bot.clientAssertion;
}

function createMessageReader(bot: RouteAuditBot) {
  const client = createDetachedLarkClient(bot);
  return (messageId: string) => larkGet(client, `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
    card_msg_content_type: 'user_card_content', with_sender_name: true,
  }, { timeoutMs: 4000 });
}

async function readRouteMessages(dataDir: string, readMessage: ReturnType<typeof createMessageReader>,
  chatId: string, sourceId: string, replyId: string | null) {
  const protection = new ProtectedResultStore(dataDir);
  const view = async (messageId: string) => {
    try {
      const result = await readMessage(messageId);
      const item = result?.code === 0 && Array.isArray(result.data?.items)
        ? result.data.items.find((entry: { message_id?: unknown; chat_id?: unknown }) => entry?.message_id === messageId && entry.chat_id === chatId)
        : undefined;
      if (!item || item.deleted) return null;
      const parsed = parseApiMessage(protection.redactMessage(item), undefined, { resolveMentions: true });
      return { text: parsed.content.slice(0, 12_000), sender: parsed.senderName?.slice(0, 200) ?? null };
    } catch { return null; }
  };
  const [source, reply] = await Promise.all([view(sourceId), replyId ? view(replyId) : null]);
  return { source, reply };
}

export async function handleSubstituteRoutesApi(req: IncomingMessage, res: ServerResponse, url: URL, deps: {
  isHostOwner: boolean;
  dataDir: string;
  findBot: (appId: string) => RouteAuditBot | undefined;
  createMessageReader?: typeof createMessageReader;
}): Promise<boolean> {
  const match = /^\/api\/bots\/(cli_[a-z0-9_]{1,120})\/substitute-routes(?:\/(om_[a-z0-9_-]{1,160}))?$/i.exec(url.pathname);
  if (!match) return false;
  res.setHeader('cache-control', 'no-store');
  if (!deps.isHostOwner) { jsonRes(res, 403, { error: 'host_owner_required' }); return true; }
  if (req.method !== 'GET') { res.setHeader('allow', 'GET'); jsonRes(res, 405, { error: 'method_not_allowed' }); return true; }
  try {
    const [, appId, messageId] = match;
    const bot = deps.findBot(appId);
    if (!bot) { jsonRes(res, 404, { error: 'bot_not_found' }); return true; }
    if (messageId) {
      const row = getSubstituteRoute(deps.dataDir, appId, messageId);
      if (!row) { jsonRes(res, 404, { error: 'route_not_found' }); return true; }
      const readMessage = (deps.createMessageReader ?? createMessageReader)(bot);
      const messages = await readRouteMessages(deps.dataDir, readMessage, row.chatId, row.messageId, row.replyMessageId);
      jsonRes(res, 200, { ...messages, chatUrl: chatAppLink(row.chatId, normalizeBrand(bot.brand)) });
      return true;
    }
    const statusParam = url.searchParams.get('status');
    const status = statuses.find(value => value === statusParam);
    const cursorParam = url.searchParams.get('cursor');
    const cursor = cursorParam === null ? undefined : Number(cursorParam);
    if ((statusParam !== null && !status) || (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor <= 0))) {
      jsonRes(res, 400, { error: 'invalid_substitute_route_filter' }); return true;
    }
    jsonRes(res, 200, listSubstituteRoutes(deps.dataDir, appId, { status, cursor }));
  } catch { jsonRes(res, 503, { error: 'substitute_routes_unavailable' }); }
  return true;
}
