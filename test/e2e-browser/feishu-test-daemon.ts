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

function configuredGroupChatId(): string | undefined {
  const raw = process.env.FEISHU_TEST_GROUP_URL;
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    const fromQuery = url.searchParams.get('chatId') ?? url.searchParams.get('chat_id');
    const candidate = fromQuery ?? url.pathname.split('/').find((part) => /^oc_[A-Za-z0-9_-]+$/.test(part));
    return candidate && /^oc_[A-Za-z0-9_-]+$/.test(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve only the regular E2E group, never an arbitrary same-named topic
 * group. The browser helper already tries [configured name, 普通群聊], because
 * the tenant's visible name can drift from the Actions secret. A direct group
 * URL is stronger evidence and also covers a renamed group. Diagnostics never
 * include any of those names, the URL, or its query string.
 */
function findTestGroupChat(chats: any[], groupName: string): { chat?: any; ambiguous: boolean } {
  const eligible = chats.filter((candidate) => candidate?.chatMode !== 'topic' && typeof candidate?.chatId === 'string');
  const expectedChatId = configuredGroupChatId();
  if (expectedChatId) {
    const matches = eligible.filter((candidate) => candidate.chatId === expectedChatId);
    // A direct URL is identity evidence, not merely another name hint. If its
    // chatId is absent, fail closed so the caller uses the UI instead of
    // mutating a different group that happens to share the fallback name.
    return { chat: matches.length === 1 ? matches[0] : undefined, ambiguous: matches.length > 1 };
  }
  const names = [...new Set([groupName, '普通群聊'].map((name) => name.trim()).filter(Boolean))];
  for (const name of names) {
    const matches = eligible.filter((candidate) => typeof candidate.name === 'string' && candidate.name.trim() === name);
    if (matches.length === 1) return { chat: matches[0], ambiguous: false };
    if (matches.length > 1) return { ambiguous: true };
  }
  return { ambiguous: false };
}

async function groupChatId(
  bot: ChatModeBot,
  groupName: string,
  deps: FeishuTestDaemonDeps,
): Promise<{ chatId: string; chats: any[] }> {
  const daemon = oneDaemon(bot, deps);
  let body: any;
  try {
    body = await daemonJson(bot, '/api/groups', {}, deps);
  } catch {
    throw new Error(`${bot} daemon could not list the configured E2E regular group`);
  }
  const chats = Array.isArray(body.chats) ? body.chats : [];
  const { chat, ambiguous } = findTestGroupChat(chats, groupName);
  if (ambiguous) {
    throw new Error(`${bot} daemon group lookup was ambiguous; refusing to choose a same-named chat`);
  }
  if (!chat) {
    throw new Error(`${bot} daemon did not list the configured E2E regular group`);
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
  if (typeof mode !== 'string' || !mode) {
    throw new Error(`${bot} daemon returned no ${kind} mode for the configured E2E regular group`);
  }
  // Daemon `shared` is written and confirmed as `topic` in the chat UI. Keep
  // the baseline in UI terms so a later IPC failure can restore it by command.
  return kind === 'reply' && mode === 'shared' ? 'topic' : mode;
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
  try {
    await daemonJson(bot, path, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode }),
    }, deps);
  } catch {
    throw new Error(`${bot} daemon could not restore the configured E2E regular group's ${kind} mode`);
  }
}

function logGroupUiFallback(bot: ChatModeBot, action: string): void {
  // Do not echo the caught error: daemon/OpenAPI failures may contain private
  // chat names, direct URLs, chatIds or request tokens.
  console.warn(`[chat-modes] ${bot} daemon could not ${action} the configured E2E regular group; using in-chat commands`);
}

/** The IPC read is an optimization; the chat UI remains the safe source of truth. */
export async function readGroupModeWithUiFallback(
  bot: ChatModeBot,
  groupName: string,
  kind: 'reply' | 'mention',
  readUi: () => Promise<string>,
  deps: FeishuTestDaemonDeps = defaultDeps,
): Promise<string> {
  try {
    return await readGroupModeViaDaemon(bot, groupName, kind, deps);
  } catch {
    logGroupUiFallback(bot, `read the ${kind} mode for`);
    return readUi();
  }
}

/** Restoring through the UI is idempotent even if a daemon write timed out after landing. */
export async function restoreGroupModeWithUiFallback(
  bot: ChatModeBot,
  groupName: string,
  kind: 'reply' | 'mention',
  mode: string,
  restoreUi: () => Promise<void>,
  deps: FeishuTestDaemonDeps = defaultDeps,
): Promise<void> {
  try {
    await restoreGroupModeViaDaemon(bot, groupName, kind, mode, deps);
  } catch {
    logGroupUiFallback(bot, `restore the ${kind} mode for`);
    await restoreUi();
  }
}
