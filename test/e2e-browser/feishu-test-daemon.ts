/** Host-side, HMAC-authenticated daemon access for chat-mode setup/teardown. */
import type { BotConfig } from '../../src/bot-registry.js';
import { loadBotConfigs } from '../../src/bot-registry.js';
import { fetchDaemonIpc } from '../../src/core/daemon-ipc-auth.js';
import {
  listOnlineDaemons,
  type OnlineDaemonInfo,
} from '../../src/utils/daemon-discovery.js';
import type { ChatModeBot } from './chat-mode-scenarios.js';
import { botDisplayNames, messageTag } from './helpers.js';

export interface FeishuTestDaemonDeps {
  daemons(): OnlineDaemonInfo[];
  configs(): BotConfig[];
  fetch(port: number, path: string, init: RequestInit): Promise<Response>;
  /** Injectable retry delay for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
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

/**
 * `/api/sessions` rows carry the runtime/stream status, not the persisted
 * `Session.status`: a logically active session reports `working`/`idle`/…
 * while its worker is resident and `dormant` when suspended or pre-created
 * without a worker (the placeholder `/status` creates after `/close`). Only
 * `closed` is terminal, matching the dashboard's own active-row predicate.
 */
function isActiveSessionRow(row: any): boolean {
  return typeof row?.status === 'string' && row.status !== 'closed';
}

/**
 * Retry window for the initial tag→session resolution. `startTopic` already
 * waited for the probe's own reply, so the row exists; this only absorbs a
 * transient daemon 503 (e.g. durable-list primary unavailable) or list
 * propagation before `/status` is typed. The `/status` wait keeps its own
 * 60s budget and reopen path.
 */
const HISTORY_RESOLVE_ATTEMPTS = 20;
const HISTORY_RESOLVE_INTERVAL_MS = 1_000;
const ROOT_MESSAGE_ID_RE = /^om_[A-Za-z0-9_-]+$/;

function fallbackToDom(reason: string): undefined {
  // Daemon history is an enhancement, never a new hard requirement: the
  // suite also runs against externally hosted bots with no local daemon
  // (BOTMUX_START_DAEMON unset / has_bots=false) and the DOM reader remains
  // the original evidence path.
  console.warn(`[e2e] authenticated thread history unavailable (${reason}); using DOM status evidence`);
  return undefined;
}

/**
 * Authenticated, daemon-persisted evidence for a probe's current thread.
 * The initial unique tag resolves one active session and freezes its root id;
 * later reads follow only the active replacement with that same root (the
 * placeholder created by /status after /close), never another topic or a closed
 * historical session. No browser layout, focus or UUID-newness heuristic is
 * involved in proving which command/reply pair belongs to the probe.
 *
 * Returns `undefined` when no unique local daemon is discoverable or initial
 * resolution exhausts its bounded retries; the caller then uses the DOM reader.
 */
export async function threadHistoryReader(
  bot: ChatModeBot,
  rootMessage: string,
  deps: FeishuTestDaemonDeps = defaultDeps,
): Promise<(() => Promise<string>) | undefined> {
  try {
    oneDaemon(bot, deps);
  } catch (error) {
    return fallbackToDom(
      `${(error as Error).message}; no uniquely matching local ${bot} daemon`,
    );
  }

  const tag = messageTag(rootMessage);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const listSessions = async (): Promise<any[]> => {
    const body = await daemonJson(bot, '/api/sessions', {}, deps);
    return Array.isArray(body.sessions) ? body.sessions : [];
  };
  const taggedActive = (rows: any[]): any[] => rows
    .filter((row) =>
      [row.previewUserFullText, row.previewUserText, row.previewTaskTitle]
        .some((value) => typeof value === 'string' && value.includes(tag)))
    .filter(isActiveSessionRow);

  let rootMessageId: string | undefined;
  let lastReason = 'no active session matched the probe tag';
  for (let attempt = 1; attempt <= HISTORY_RESOLVE_ATTEMPTS; attempt++) {
    try {
      const active = taggedActive(await listSessions());
      if (active.length === 1) {
        const candidate = active[0].rootMessageId;
        if (typeof candidate === 'string' && ROOT_MESSAGE_ID_RE.test(candidate)) {
          rootMessageId = candidate;
          break;
        }
        lastReason = 'matched session has no valid root message identity';
      } else {
        lastReason = `ambiguous ownership (${active.length} active matches)`;
      }
    } catch (error) {
      lastReason = error instanceof Error ? error.message : String(error);
    }
    if (attempt < HISTORY_RESOLVE_ATTEMPTS) await sleep(HISTORY_RESOLVE_INTERVAL_MS);
  }
  if (!rootMessageId) return fallbackToDom(`initial resolution failed: ${lastReason}`);

  return async () => {
    const rooted = (await listSessions()).filter((row) => row.rootMessageId === rootMessageId);
    const current = rooted.filter(isActiveSessionRow);
    if (current.length !== 1) return '';
    const sessionId = current[0].sessionId;
    if (typeof sessionId !== 'string' || !sessionId) return '';
    const body = await daemonJson(
      bot,
      `/api/sessions/${encodeURIComponent(sessionId)}/history?limit=50&preload=1`,
      {},
      deps,
    );
    const messages: any[] = Array.isArray(body.messages) ? body.messages : [];
    const texts = messages
      .filter((message) => !message.deleted && typeof message.content === 'string')
      .map((message) => message.content.replace(/\r\n?/g, '\n').trim())
      .filter((content) => content.length > 0);
    return texts.length > 0 ? `${texts.join('\n')}\n` : '';
  };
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

const OC_CHAT_ID_RE = /^oc_[A-Za-z0-9_-]+$/;

/**
 * The daemon could not be reached or answered (discovery / HTTP / timeout).
 * The in-chat command path is a safe fallback for this class: the browser is
 * already parked on the group the scenario opened.
 */
export class GroupDaemonTransportError extends Error {}

/**
 * The daemon answered but group identity could not be resolved uniquely
 * (same-name ambiguity, configured chatId absent, malformed URL identity).
 * Degrading to name-based UI clicks could mutate the wrong same-named group,
 * so callers must fail rather than guess.
 */
export class GroupIdentityError extends Error {}

type ConfiguredGroupChatId =
  | { kind: 'none' }
  | { kind: 'id'; id: string }
  | { kind: 'invalid' };

/**
 * Read the identity anchor from FEISHU_TEST_GROUP_URL. An empty `chatId=`
 * query is treated as absent so a valid path id still wins; a non-empty but
 * malformed query is an explicit bad identity and fails closed.
 */
function configuredGroupChatId(): ConfiguredGroupChatId {
  const raw = process.env.FEISHU_TEST_GROUP_URL;
  if (!raw) return { kind: 'none' };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { kind: 'none' };
  }
  const queryRaw = url.searchParams.get('chatId') ?? url.searchParams.get('chat_id');
  if (queryRaw !== null) {
    const query = queryRaw.trim();
    if (query) {
      return OC_CHAT_ID_RE.test(query) ? { kind: 'id', id: query } : { kind: 'invalid' };
    }
    // Empty query: fall through to the path id instead of shadowing it.
  }
  const pathId = url.pathname.split('/').find((part) => OC_CHAT_ID_RE.test(part));
  return pathId ? { kind: 'id', id: pathId } : { kind: 'none' };
}

/**
 * Resolve only the regular E2E group, never an arbitrary same-named topic
 * group. The browser helper already tries [configured name, 普通群聊], because
 * the tenant's visible name can drift from the Actions secret. A direct group
 * URL is stronger evidence and also covers a renamed group. Diagnostics never
 * include any of those names, the URL, or its query string.
 */
function resolveTestGroupChat(chats: any[], groupName: string): { chat: any } {
  const eligible = chats.filter((candidate) => candidate?.chatMode !== 'topic' && typeof candidate?.chatId === 'string');
  const configured = configuredGroupChatId();
  if (configured.kind === 'invalid') {
    throw new GroupIdentityError('configured E2E group URL carries an invalid chat identity');
  }
  if (configured.kind === 'id') {
    const matches = eligible.filter((candidate) => candidate.chatId === configured.id);
    // A direct URL is identity evidence, not merely another name hint. If its
    // chatId is absent or duplicated, fail closed instead of name-guessing.
    if (matches.length === 1) return { chat: matches[0] };
    throw new GroupIdentityError('configured E2E group URL chatId is not uniquely present in the daemon list');
  }
  const names = [...new Set([groupName, '普通群聊'].map((name) => name.trim()).filter(Boolean))];
  for (const name of names) {
    const matches = eligible.filter((candidate) => typeof candidate.name === 'string' && candidate.name.trim() === name);
    if (matches.length === 1) return { chat: matches[0] };
    if (matches.length > 1) {
      throw new GroupIdentityError('daemon group lookup was ambiguous; refusing to choose a same-named chat');
    }
  }
  throw new GroupIdentityError('daemon did not list the configured E2E regular group');
}

async function groupChatId(
  bot: ChatModeBot,
  groupName: string,
  deps: FeishuTestDaemonDeps,
): Promise<{ chatId: string; chats: any[] }> {
  let daemon: OnlineDaemonInfo;
  try {
    daemon = oneDaemon(bot, deps);
  } catch {
    throw new GroupDaemonTransportError(`${bot} daemon discovery failed`);
  }
  let body: any;
  try {
    body = await daemonJson(bot, '/api/groups', {}, deps);
  } catch {
    throw new GroupDaemonTransportError(`${bot} daemon could not list the configured E2E regular group`);
  }
  const chats = Array.isArray(body.chats) ? body.chats : [];
  const { chat } = resolveTestGroupChat(chats, groupName);
  if (typeof chat.chatId !== 'string') {
    throw new GroupIdentityError('daemon group entry is missing a chatId');
  }
  groupChatIds.set(`${daemon.larkAppId}\0${groupName}`, chat.chatId);
  return { chatId: chat.chatId, chats };
}

async function cachedGroupChatId(
  bot: ChatModeBot,
  groupName: string,
  deps: FeishuTestDaemonDeps,
): Promise<string> {
  let daemon: OnlineDaemonInfo;
  try {
    daemon = oneDaemon(bot, deps);
  } catch {
    throw new GroupDaemonTransportError(`${bot} daemon discovery failed`);
  }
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
    throw new GroupDaemonTransportError(`${bot} daemon could not restore the configured E2E regular group's ${kind} mode`);
  }
}

function logGroupUiFallback(bot: ChatModeBot, action: string): void {
  // Do not echo the caught error: daemon/OpenAPI failures may contain private
  // chat names, direct URLs, chatIds or request tokens.
  console.warn(`[chat-modes] ${bot} daemon could not ${action} the configured E2E regular group; using in-chat commands`);
}

/**
 * The IPC read is an optimization; the chat UI remains the fallback for a
 * transport failure (the browser is already on the opened group). An identity
 * conflict must propagate: the UI name match could target a different group.
 */
export async function readGroupModeWithUiFallback(
  bot: ChatModeBot,
  groupName: string,
  kind: 'reply' | 'mention',
  readUi: () => Promise<string>,
  deps: FeishuTestDaemonDeps = defaultDeps,
): Promise<string> {
  try {
    return await readGroupModeViaDaemon(bot, groupName, kind, deps);
  } catch (error) {
    if (!(error instanceof GroupDaemonTransportError)) throw error;
    logGroupUiFallback(bot, `read the ${kind} mode for`);
    return readUi();
  }
}

/**
 * Restoring through the UI is idempotent even if a daemon write timed out
 * after landing. Identity conflicts are not swallowed (see read wrapper).
 */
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
  } catch (error) {
    if (!(error instanceof GroupDaemonTransportError)) throw error;
    logGroupUiFallback(bot, `restore the ${kind} mode for`);
    await restoreUi();
  }
}
