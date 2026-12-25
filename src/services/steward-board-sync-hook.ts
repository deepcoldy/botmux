import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { resolveBotsConfigFile } from '../core/config-dir.js';
import { resolveBotmuxDataDir } from '../core/data-dir.js';
import { normalizeStewardConfig, stewardBoardSyncHookOn } from '../core/decision-board/model.js';
import { boardSyncHookProtocolFor, type BoardSyncHookProtocol } from '../core/decision-board/board-sync-clis.js';
import { findAuthenticatedAncestorSessionContext } from '../core/session-marker.js';
import type { Session } from '../types.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLock } from '../utils/file-lock.js';
import { openDatabaseSyncOrThrow } from './sqlite-compat.js';
import { HOOK_CHAT_ID, HOOK_MESSAGE_ID, hookObject, stewardBoardHookSignals, type BoardHookSignals } from './steward-board-sync-signals.js';

const ID = /^[A-Za-z0-9_-]{1,160}$/;
const THREAD = /^omt_[A-Za-z0-9_-]+$/;
const STATE_FILE = '.botmux-steward-board-sync.json';
const MAX_STATE_BYTES = 65_536;
/**
 * The ledger lock guards synchronous ledger updates and Stop's read-only SQLite
 * decision (150ms busy timeout per query); the 3s IPC runs outside it.
 * A short bounded wait lets a concurrent hook in the same workspace merge instead
 * of dropping its turn signal; the hook has a 9s agy timeout, so 1s is safe.
 * On expiry acquisition throws and the outer catch fails the hook open to {}.
 */
const LOCK_WAIT_MS = 1_000;
const OPEN_STATES = new Set(['decide', 'accept', 'active', 'waiting']);
const TERMINAL_STATES = new Set(['done', 'closed']);
export type StewardBoardSyncHookResult = {
  decision?: 'continue' | 'block';
  reason?: string;
  followup_message?: string;
};
type HookRecord = Record<string, unknown>;
interface Match { seq: number; title: string; state: string; updated_at: number }
interface LinkRow extends Match { kind: string; ref: string }

export interface StewardBoardSyncHookDeps {
  /** The existing session-authenticated board IPC; the hook never opens a writable board. */
  syncTarget(input: { sessionId: string; larkAppId: string; links: string[] }): Promise<boolean>;
  /** Test seam for a persistent CLI's worker marker. */
  startPid?: number;
  /** Optional CLI identifier passed from `botmux hook <cliId> board-sync`. */
  cliId?: string;
}

function readScratchState(path: string): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_STATE_BYTES) throw new Error('invalid_hook_file');
    const bytes = Buffer.alloc(MAX_STATE_BYTES + 1), size = readSync(fd, bytes, 0, bytes.length, 0);
    if (size > MAX_STATE_BYTES) throw new Error('oversized_hook_file');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)));
  } finally { closeSync(fd); }
}

function readLedger(path: string): Map<string, BoardHookSignals> {
  const saved = existsSync(path) ? hookObject(readScratchState(path)) : {};
  return new Map(Object.entries(saved)
    .filter(([stateKey]) => stateKey.length <= 650)
    .slice(-32)
    .map(([stateKey, state]) => [stateKey, stateSignals(state)]));
}

function writeLedger(path: string, states: Map<string, BoardHookSignals>): void {
  atomicWriteFileSync(path, JSON.stringify(Object.fromEntries([...states].slice(-32))), { mode: 0o600, followTargetSymlink: false });
}

function rows<T>(path: string, sql: string, args: unknown[]): T[] {
  if (!existsSync(path)) return [];
  const db = openDatabaseSyncOrThrow(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 150');
    return db.prepare(sql).all(...args) as T[];
  } finally { db.close(); }
}

function stewardConfig(app: string, env: NodeJS.ProcessEnv) {
  const parsed: unknown = JSON.parse(readFileSync(resolveBotsConfigFile({ env }), 'utf8'));
  const object = hookObject(parsed);
  const bots = Array.isArray(parsed) ? parsed : Array.isArray(object.bots) ? object.bots : typeof object.larkAppId === 'string' ? [object] : [];
  if (!Array.isArray(bots)) return null;
  const matches = bots.map(hookObject).filter(bot => bot.larkAppId === app);
  if (matches.length !== 1) return null;
  const normalized = normalizeStewardConfig(matches[0]!.steward);
  return normalized.ok && stewardBoardSyncHookOn(normalized.value ?? undefined) ? normalized.value : null;
}

function sessionRecord(data: string, app: string, session: string): HookRecord {
  const records = rows<{ row: string }>(join(data, 'session-stores', app, 'sessions.db'), 'SELECT row FROM sessions WHERE session_id = ?', [session]);
  return records.length === 1 ? hookObject(JSON.parse(records[0]!.row)) : {};
}

function topicRefs(data: string, app: string, chat: string, root?: string, directSession?: string, thread?: string): string[] {
  const refs = new Set<string>(directSession ? [`session=${directSession}`] : []);
  if (thread && THREAD.test(thread) && HOOK_CHAT_ID.test(chat)) refs.add(`thread=${chat}/${thread}`);
  if (!root || !HOOK_MESSAGE_ID.test(root) || !HOOK_CHAT_ID.test(chat)) return [...refs];
  const stores = join(data, 'session-stores');
  if (!existsSync(stores)) return [...refs];
  const apps = [app, ...readdirSync(stores).filter(name => name !== app && /^cli_[A-Za-z0-9_-]+$/.test(name))];
  for (const candidate of apps) {
    const records = rows<{ session_id: string; thread: unknown }>(join(stores, candidate, 'sessions.db'),
      "SELECT session_id, json_extract(row, '$.larkThreadId') AS thread FROM sessions WHERE chat_id = ? AND root_message_id = ?", [chat, root]);
    for (const record of records) {
      if (ID.test(record.session_id)) refs.add(`session=${record.session_id}`);
      if (typeof record.thread === 'string' && THREAD.test(record.thread)) refs.add(`thread=${chat}/${record.thread}`);
    }
  }
  return [...refs];
}

function boardMatches(data: string, app: string, refs: string[], history = false): Match[] {
  const path = join(data, 'decision-board.sqlite');
  let links: LinkRow[];
  if (history) {
    const events = rows<Match & { text: string }>(path,
      "SELECT i.seq, i.title, i.state, i.updated_at, e.text FROM board_items i JOIN board_events e USING (app_id, seq) WHERE i.app_id = ? AND e.kind = 'link'", [app]);
    links = events.flatMap(event => event.text.replace(/^移除 /, '').split('，').map(token => {
      const split = token.indexOf('=');
      return { ...event, kind: token.slice(0, split), ref: token.slice(split + 1).split('|')[0]! };
    }));
  } else {
    links = rows<LinkRow>(path,
      "SELECT i.seq, i.title, i.state, i.updated_at, l.kind, l.ref FROM board_items i JOIN board_links l USING (app_id, seq) WHERE i.app_id = ? AND l.kind IN ('session', 'thread')", [app]);
  }
  const wanted = new Set(refs);
  return [...new Map(links.filter(link => wanted.has(`${link.kind}=${link.ref}`)).map(({ seq, title, state, updated_at }) =>
    [seq, { seq, title, state, updated_at }])).values()].sort((a, b) => a.seq - b.seq);
}

function turnOrigin(data: string, session: string, turn: string, record: HookRecord, env: NodeJS.ProcessEnv) {
  const events = rows<{ at: number; payload: string }>(join(data, 'session-turns', 'turns.sqlite'),
    "SELECT at, payload FROM events WHERE session_id = ? AND turn_id = ? AND (event_key LIKE 'input:%' OR event_key LIKE 'anchor:%') ORDER BY seq", [session, turn]);
  if (events.some(event => !Number.isSafeInteger(event.at))) throw new Error('invalid_turn_timestamp');
  const placements = events.map(event => hookObject(hookObject(JSON.parse(event.payload)).inbound).placement).map(hookObject);
  const placement = placements.find(value => value.kind);
  let root = placement?.kind === 'thread' ? placement.rootMessageId : undefined;
  if (!placement && (record.scope ?? env.BOTMUX_SESSION_SCOPE) !== 'chat') root = record.rootMessageId ?? env.BOTMUX_ROOT_MESSAGE_ID;
  const last = hookObject(record.lastTurn);
  const started = events.length ? Math.min(...events.map(event => event.at))
    : last.turnId === turn && Number.isSafeInteger(last.startedAt) ? last.startedAt as number : undefined;
  return { started, root: typeof root === 'string' && HOOK_MESSAGE_ID.test(root) ? root : undefined };
}

function humanTopicRoot(data: string, session: string, root: string): boolean {
  return rows(join(data, 'session-turns', 'turns.sqlite'),
    `SELECT 1 FROM events WHERE session_id = ? AND event_key = ?
      AND json_extract(payload, '$.inbound.messageId') = ? AND json_extract(payload, '$.inbound.via') = 'lark'
      AND json_extract(payload, '$.inbound.sender.type') = 'user' AND json_extract(payload, '$.inbound.placement.kind') = 'thread'
      AND json_extract(payload, '$.inbound.placement.rootMessageId') = ? LIMIT 1`, [session, 'input:' + root, root, root]).length > 0;
}

function stopReason(data: string, app: string, chat: string, stewardChat: string | undefined, session: string, turn: string,
  record: HookRecord, current: BoardHookSignals, env: NodeJS.ProcessEnv): string | undefined {
  if (current.continued === true) return;
  const advancing = current.substantiveAction === true || current.finalSuggestsStateChange === true;
  const addCandidate = chat === stewardChat && HOOK_CHAT_ID.test(chat) && record.chatId === chat && record.scope === 'thread'
    && current.boardAdded !== true && (current.sentFinal === true || current.substantiveAction === true);
  const updateCandidate = advancing && current.boardUpdated !== true;
  if (!addCandidate && !updateCandidate) return;
  const { started, root } = turnOrigin(data, session, turn, record, env);
  const thread = root && root === record.rootMessageId && typeof record.larkThreadId === 'string' && THREAD.test(record.larkThreadId)
    ? record.larkThreadId : undefined;
  const refs = topicRefs(data, app, chat, root, session, thread);
  const matches = boardMatches(data, app, refs);
  if (!matches.length) {
    if (!addCandidate || !root || !thread || !(current.dispatched === true || humanTopicRoot(data, session, root)) || boardMatches(data, app, refs, true).length) return;
    return `本管家群话题尚未入看板。立即执行一次 \`botmux board add '<事项标题>' --key 'steward-thread:${thread}' --link 'thread=${chat}/${thread}|管家群对话'\`，`
      + '以上为第一条话题关联，按本轮结果选状态。已彻底结案且无后续跟进用 `--state done`，仅入历史；'
      + '卡在 owner 本人确认、拍板选方向或亲手操作（建包、2FA、审批、授权）用 `--state decide` 并附 `--ask`/`--option` 或明确动作，进「待你拍板」视图，卡片开关开着时自动发拍板卡；'
      + '只有等外部第三方（PR 作者、评审、外部团队）或前置依赖才用 `--state waiting --waiting-on "<在等谁和什么>"`，owner 卡点严禁放 waiting 靠 --next-check 顺延；'
      + '已派活用 `--state active` 并追加执行群 `--link chat=...` 与第二条执行话题 `--link thread=...`；'
      + '已交付待核对用 `--state accept`。建项后立即结束，禁止重发飞书消息。';
  }
  if (!updateCandidate || started === undefined) return;
  const open = matches.filter(item => OPEN_STATES.has(item.state));
  const relevant = open.length ? open : matches;
  if (relevant.some(item => item.updated_at > started)) return;
  const items = relevant.map(item => `#${item.seq} ${JSON.stringify(item.title.replace(/\s+/g, ' ').slice(0, 90))}（${item.state}）`).join('、');
  if (open.length) return `看板 ${items} 本轮未同步。按本轮结果选中对应事项，只执行一次 botmux board set，写进展和已有文档链接。`
    + '重派 active，交付待核对 accept；卡在 owner 本人确认、拍板选方向或亲手操作转 decide（附选项或明确动作，不得用 waiting 顺延）；只有等外部第三方或前置依赖才用 waiting 并加 --waiting-on；已承接收口 done。执行后立即结束，禁止重发飞书消息。';
  if (matches.every(item => TERMINAL_STATES.has(item.state))) return `本话题已绑定终态看板 ${items}，本轮有新推进。只执行一次 \`botmux board set\` 重开原项；`
    + '确属独立任务时改用一次 `botmux board add`。重派用 active；待 owner 拍板、确认或需 owner 亲手操作转 decide；等外部第三方或前置依赖才用 waiting 并加 --waiting-on；已交付待核对用 accept。写入本轮进展和相关链接后立即结束，禁止重发飞书消息。';
}

function stateSignals(raw: unknown): BoardHookSignals {
  const value = hookObject(raw), signals: BoardHookSignals = {};
  for (const key of ['substantiveAction', 'boardUpdated', 'boardAdded', 'dispatched', 'sentFinal', 'finalSuggestsStateChange', 'continued'] as const) {
    if (value[key] === true) signals[key] = true;
  }
  return signals;
}

function normalizeHookEvent(input: HookRecord): 'PostToolUse' | 'Stop' | null {
  const raw = typeof input.hookEventName === 'string' && input.hookEventName
    ? input.hookEventName
    : typeof input.hook_event_name === 'string' ? input.hook_event_name : '';
  if (raw === 'PostToolUse' || raw === 'postToolUse' || raw === 'post_tool_use' || raw === 'afterShellExecution') return 'PostToolUse';
  if (raw === 'Stop' || raw === 'stop') return 'Stop';
  return null;
}

function resolveHookProtocol(input: HookRecord, cliId?: string): BoardSyncHookProtocol {
  const explicit = boardSyncHookProtocolFor(cliId);
  if (explicit) return explicit;
  // Infer protocol from native payload fields when invoked via generic `botmux hook board-sync` or direct unit call.
  if (input.hookEventName === 'PostToolUse' || input.hookEventName === 'Stop'
    || input.terminationReason !== undefined || input.artifactDirectoryPath !== undefined || input.toolCall !== undefined) {
    return 'antigravity';
  }
  if (input.hook_event_name === 'postToolUse' || input.hook_event_name === 'afterShellExecution'
    || input.hook_event_name === 'stop' || input.loop_count !== undefined || input.conversation_id !== undefined) {
    return 'cursor';
  }
  if (input.hookEventName === 'post_tool_use' || input.hookEventName === 'stop'
    || input.stopHookActive !== undefined || input.toolName !== undefined) {
    return 'grok';
  }
  return 'claude';
}

function stopAllowedForProtocol(protocol: BoardSyncHookProtocol, input: HookRecord): boolean {
  if (protocol === 'antigravity') {
    return input.terminationReason === 'NO_TOOL_CALL' && input.continuationActive !== true;
  }
  if (protocol === 'cursor') {
    if (input.status !== undefined && input.status !== 'completed') return false;
    if (typeof input.loop_count === 'number' && input.loop_count > 0) return false;
    return input.stop_hook_active !== true && input.continuationActive !== true;
  }
  // Claude Code / Seed / Relay / Codex / Codex App / Grok
  if (input.stop_hook_active === true || input.stopHookActive === true || input.continuationActive === true) return false;
  // Subagent stop hooks carry a distinct agent_id; only guard the main turn.
  if (typeof input.agent_id === 'string' && input.agent_id.trim() && input.agent_id !== input.session_id) return false;
  // Grok also fires a passive Stop at session teardown (`reason: 'channel_closed' | 'shutdown'`).
  if (protocol === 'grok' && typeof input.reason === 'string' && input.reason !== '' && input.reason !== 'end_turn') return false;
  return true;
}

function formatStopContinuation(protocol: BoardSyncHookProtocol, reason: string): StewardBoardSyncHookResult {
  if (protocol === 'antigravity') return { decision: 'continue', reason };
  if (protocol === 'cursor') return { followup_message: reason };
  return { decision: 'block', reason };
}

function resolveConversationId(protocol: BoardSyncHookProtocol, input: HookRecord, session: string): string | null {
  if (protocol === 'antigravity') {
    return typeof input.conversationId === 'string' && ID.test(input.conversationId) ? input.conversationId : null;
  }
  const candidates = [input.conversationId, input.conversation_id, input.session_id, input.sessionId, session];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && ID.test(candidate)) return candidate;
  }
  return null;
}

/** Fail-open multi-agent board sync hook protocol. No app id means no config, session or board IO. */
export async function runStewardBoardSyncHook(payload: unknown, env: NodeJS.ProcessEnv, deps: StewardBoardSyncHookDeps): Promise<StewardBoardSyncHookResult> {
  try {
    const app = env.BOTMUX_LARK_APP_ID ?? '';
    if (!ID.test(app)) return {};
    const input = hookObject(payload);
    const event = normalizeHookEvent(input);
    if (!event) return {};
    const protocol = resolveHookProtocol(input, deps.cliId);
    if (event === 'Stop' && !stopAllowedForProtocol(protocol, input)) return {};
    const steward = stewardConfig(app, env);
    if (!steward) return {};
    const session = env.BOTMUX_SESSION_ID ?? '', chat = env.BOTMUX_CHAT_ID ?? '';
    if (!ID.test(session)) return {};
    const conversation = resolveConversationId(protocol, input, session);
    if (!conversation) return {};
    const directory = input.artifactDirectoryPath;
    if (protocol === 'antigravity' && (typeof directory !== 'string' || !isAbsolute(directory))) return {};
    const data = resolveBotmuxDataDir({ env });
    const scratch = typeof directory === 'string' && isAbsolute(directory)
      ? join(directory, 'scratch')
      : join(data, 'steward-board-sync', session);
    const path = join(scratch, STATE_FILE);
    // The first Post can hold the lock before it creates the ledger file.
    if (event === 'Stop' && !existsSync(scratch)) return {};
    const privateChatPending = !steward.chatId && steward.taskBoardCard === true;
    let signals = event === 'PostToolUse' ? stewardBoardHookSignals(input, chat, steward.chatId, privateChatPending) : { flags: {}, targets: [] };
    if (event === 'PostToolUse' && !Object.keys(signals.flags).length && !signals.targets.length) return {};
    const record = sessionRecord(data, app, session);
    if (record.assistantOwnerOpenId || (record.larkAppId && record.larkAppId !== app) || (record.sessionId && record.sessionId !== session)) return {};
    let stewardChat = steward.chatId;
    if (privateChatPending) {
      const { resolveStewardChat } = await import('../core/decision-board/steward-chat.js');
      stewardChat = resolveStewardChat(app, steward, {
        owner: () => env.BOTMUX_OWNER_OPEN_ID,
        sessions: () => rows<{ row: string }>(join(data, 'session-stores', app, 'sessions.db'), 'SELECT row FROM sessions', [])
          .map(value => JSON.parse(value.row) as Session),
      })?.chatId;
      if (event === 'PostToolUse') signals = stewardBoardHookSignals(input, chat, stewardChat);
    }
    const { flags, targets } = signals;
    if (event === 'PostToolUse' && !Object.keys(flags).length && !targets.length) return {};
    const marker = findAuthenticatedAncestorSessionContext(data, deps.startPid);
    if (marker && marker.sessionId !== session) return {};
    const turn = marker?.turnId ?? record.lastCliInputTurnId ?? env.BOTMUX_TURN_ID;
    if (typeof turn !== 'string' || !ID.test(turn)) return {};
    mkdirSync(scratch, { recursive: true, mode: 0o700 });
    if (!lstatSync(scratch).isDirectory() || lstatSync(scratch).isSymbolicLink()) return {};
    const key = `${app}/${session}/${conversation}/${turn}`;
    // The daemon IPC can take up to the 3s budget. It must run OUTSIDE the
    // shared scratch lock: the ledger file is workspace-scoped and its key is
    // per turn, so a slow IPC inside the lock would make a concurrent hook in
    // the same workspace lose its activation/continuation. The ledger lock is
    // acquired with a short wait.
    if (event === 'PostToolUse') {
      for (const target of targets) {
        try {
          const links = topicRefs(data, app, target.chatId, target.rootMessageId);
          if (links.length && await deps.syncTarget({ sessionId: session, larkAppId: app, links })) flags.boardUpdated = true;
        } catch { /* Board/IPC failure leaves Stop's bounded continuation available. */ }
      }
    }
    if (event === 'PostToolUse') {
      await withFileLock(path, async () => {
        const states = readLedger(path);
        const current = states.get(key) ?? {};
        Object.assign(current, flags);
        states.delete(key); states.set(key, current);
        writeLedger(path, states);
      }, { maxWaitMs: LOCK_WAIT_MS });
      return {};
    }
    // The full Stop decision stays inside the bounded lock: the ledger read,
    // the SQLite evaluation and the one-shot `continued` claim must be
    // linearizable with concurrent PostToolUse flag writes in the same
    // workspace. Evaluating from a snapshot taken before acquiring the lock
    // let a concurrent Post land between the read and the claim, producing a
    // missed or stale continuation. The 3s daemon IPC is the only slow step
    // and already runs outside the lock; these are local read-only queries.
    return await withFileLock(path, async () => {
      const states = readLedger(path);
      const current = states.get(key) ?? {};
      if (current.continued === true) return {};
      const reason = stopReason(data, app, chat, stewardChat, session, turn, record, current, env);
      if (!reason) return {};
      current.continued = true;
      states.delete(key); states.set(key, current);
      writeLedger(path, states);
      return formatStopContinuation(protocol, reason);
    }, { maxWaitMs: LOCK_WAIT_MS });
  } catch { return {}; }
}
