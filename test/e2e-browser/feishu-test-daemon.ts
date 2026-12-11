/** Host-side, HMAC-authenticated daemon access for chat-mode setup/teardown. */
import type { BotConfig } from '../../src/bot-registry.js';
import { loadBotConfigs } from '../../src/bot-registry.js';
import { fetchDaemonIpc } from '../../src/core/daemon-ipc-auth.js';
import {
  listOnlineDaemons,
  type OnlineDaemonInfo,
} from '../../src/utils/daemon-discovery.js';
import type { ChatModeBot } from './chat-mode-scenarios.js';
import { botDisplayNames } from './helpers.js';

export interface FeishuTestDaemonDeps {
  daemons(): OnlineDaemonInfo[];
  configs(): BotConfig[];
  fetch(port: number, path: string, init: RequestInit): Promise<Response>;
}

const defaultDeps: FeishuTestDaemonDeps = {
  daemons: () => listOnlineDaemons(),
  configs: () => loadBotConfigs(),
  fetch: (port, path, init) => fetchDaemonIpc(port, path, {
    ...init,
    signal: AbortSignal.timeout(10_000),
  }),
};

export function localTestDaemonEnabled(): boolean {
  return process.env.BOTMUX_START_DAEMON === '1' || process.env.BOTMUX_START_DAEMON === 'true';
}

function cliMatches(bot: ChatModeBot, cliId: string | undefined): boolean {
  return bot === 'Claude'
    ? cliId === 'claude-code' || cliId === 'claude'
    : cliId === 'codex';
}

function nameMatches(bot: ChatModeBot, name: string | undefined): boolean {
  return !!name && botDisplayNames(bot).includes(name);
}

function oneDaemon(bot: ChatModeBot, deps: FeishuTestDaemonDeps): OnlineDaemonInfo {
  const daemons = deps.daemons();
  const named = daemons.filter((daemon) => nameMatches(bot, daemon.botName));
  const matches = named.length > 0 ? named : daemons.filter((daemon) => cliMatches(bot, daemon.cliId));
  if (matches.length !== 1) {
    throw new Error(`Expected one local ${bot} daemon, found ${matches.length}`);
  }
  return matches[0];
}

/** Exact Bot credentials for best-effort OpenAPI teardown of its session group. */
export function testBotLarkAppIds(bot: ChatModeBot, deps: FeishuTestDaemonDeps = defaultDeps): string[] {
  if (localTestDaemonEnabled()) {
    try {
      return [oneDaemon(bot, deps).larkAppId];
    } catch {
      // Fall back to the config file below; the daemon may still be starting.
    }
  }
  try {
    const configs = deps.configs();
    const named = configs.filter((config) =>
      nameMatches(bot, config.displayName) || nameMatches(bot, config.name));
    const matches = named.length > 0 ? named : configs.filter((config) => cliMatches(bot, config.cliId));
    return [...new Set(matches
      .filter((config) => config.apiOnly !== true && !!config.larkAppId)
      .map((config) => config.larkAppId))];
  } catch {
    return [];
  }
}

async function daemonJson(
  bot: ChatModeBot,
  path: string,
  init: RequestInit = {},
  deps: FeishuTestDaemonDeps,
): Promise<any> {
  const daemon = oneDaemon(bot, deps);
  const response = await deps.fetch(daemon.ipcPort, path, init);
  const body = await response.json().catch(() => ({})) as any;
  if (!response.ok || body?.ok === false) {
    throw new Error(`${bot} daemon ${init.method ?? 'GET'} ${path} failed: HTTP ${response.status} ${body?.error ?? body?.reason ?? ''}`.trim());
  }
  return body;
}

export async function readDmModeViaDaemon(
  bot: ChatModeBot,
  deps: FeishuTestDaemonDeps = defaultDeps,
): Promise<'chat' | 'new-topic' | 'group'> {
  const body = await daemonJson(bot, '/api/bot-default-oncall', {}, deps);
  if (body.p2pMode === 'thread') return 'new-topic';
  if (body.p2pMode === 'group') return 'group';
  if (body.p2pMode === 'chat') return 'chat';
  throw new Error(`Invalid p2pMode from ${bot} daemon`);
}

export async function restoreDmModeViaDaemon(
  bot: ChatModeBot,
  mode: string,
  deps: FeishuTestDaemonDeps = defaultDeps,
): Promise<void> {
  const p2pMode = mode === 'group' ? 'group' : mode === 'topic' || mode === 'new-topic' ? 'thread' : 'chat';
  await daemonJson(bot, '/api/bot-p2p-mode', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ p2pMode }),
  }, deps);
}

const groupChatIds = new Map<string, string>();

async function groupChatId(
  bot: ChatModeBot,
  groupName: string,
  deps: FeishuTestDaemonDeps,
): Promise<{ chatId: string; chats: any[] }> {
  const daemon = oneDaemon(bot, deps);
  const body = await daemonJson(bot, '/api/groups', {}, deps);
  const chats = Array.isArray(body.chats) ? body.chats : [];
  const chat = chats.find((candidate: any) => candidate?.name === groupName);
  if (!chat || typeof chat.chatId !== 'string') {
    throw new Error(`${bot} daemon did not list the test group ${groupName}`);
  }
  groupChatIds.set(`${daemon.larkAppId}\0${groupName}`, chat.chatId);
  return { chatId: chat.chatId, chats };
}

async function cachedGroupChatId(
  bot: ChatModeBot,
  groupName: string,
  deps: FeishuTestDaemonDeps,
): Promise<string> {
  const daemon = oneDaemon(bot, deps);
  return groupChatIds.get(`${daemon.larkAppId}\0${groupName}`)
    ?? (await groupChatId(bot, groupName, deps)).chatId;
}

export async function readGroupModeViaDaemon(
  bot: ChatModeBot,
  groupName: string,
  kind: 'reply' | 'mention',
  deps: FeishuTestDaemonDeps = defaultDeps,
): Promise<string> {
  const { chatId, chats } = await groupChatId(bot, groupName, deps);
  const chat = chats.find((candidate: any) => candidate?.chatId === chatId);
  const mode = kind === 'reply' ? chat?.replyMode?.effective : chat?.mentionMode;
  if (typeof mode !== 'string' || !mode) throw new Error(`Missing ${kind} mode for ${groupName}`);
  return mode;
}

export async function restoreGroupModeViaDaemon(
  bot: ChatModeBot,
  groupName: string,
  kind: 'reply' | 'mention',
  mode: string,
  deps: FeishuTestDaemonDeps = defaultDeps,
): Promise<void> {
  const chatId = await cachedGroupChatId(bot, groupName, deps);
  const path = kind === 'reply'
    ? `/api/group-reply-mode/${encodeURIComponent(chatId)}`
    : `/api/group-mention-mode/${encodeURIComponent(chatId)}`;
  await daemonJson(bot, path, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode }),
  }, deps);
}
