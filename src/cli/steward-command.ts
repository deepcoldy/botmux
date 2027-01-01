import { randomUUID } from 'node:crypto';
import {
  formatStewardSnapshot,
  isStewardSnapshotView,
  normalizeStewardSnapshotInteger,
  STEWARD_SNAPSHOT_DEFAULT_MESSAGE_PREVIEW_CHARS,
  STEWARD_SNAPSHOT_DEFAULT_STALE_HOURS,
  STEWARD_SNAPSHOT_MAX_MESSAGE_PREVIEW_CHARS,
  STEWARD_SNAPSHOT_MAX_STALE_HOURS,
  type StewardSnapshotDocument,
} from '../core/steward/snapshot.js';

export const STEWARD_IPC_TIMEOUT_MS = 90_000;

export const STEWARD_CLI_USAGE = `botmux steward — 当前管家会话的 owner 代发与跨 Bot 只读工具

用法:
  botmux steward send-as-owner (--chat-id <oc_...> | --reply-to <om_...>)
      [--chat-id <oc_...>] [--thread]
      [--mention <on_union_id:name|user_id:name|ou_open_id:name|bot:机器人名> ...]
      (--text <正文> | --content-file <path|-> | stdin)
      [--client-request-id <幂等键>] [--plain] [--wait-ack] [--wait-ack-timeout <ms>] [--json]
  botmux steward sessions [--all-machines | --machine <id>]
      [--bot <appId>] [--status <status[,status...]> ...] [--query <关键词>] [--json]
  botmux steward session-messages --session-id <目标会话>
      [--machine <id>] [--limit <1-100>] [--json]
  botmux steward snapshot [--view <all|active|waiting|decide|accept>]
      [--stale-hours <0-8760>] [--all-machines] [--include-pr]
      [--message-preview-chars <0-2000>] [--json]
  botmux steward digest [同 snapshot 参数]

仅在已启用且配置了管家群的当前管家会话中可用。send-as-owner 经中心化平台的
im:message.send_as_user 短效授权发送；仅 @Bot 时额外按需申请 im:chat.members:read。
不提供插件依赖，也绝不回显 token。
引用回复用 --reply-to；--thread 表示话题内回复，不能单独用于群顶层发消息。
--mention 推荐用 on_ union_id 或租户 user_id：前者在同一开发商内稳定，后者在同租户
跨应用稳定。兼容 ou_ open_id 入参，但会先由管家应用换算 union_id；换算失败即拒绝，
绝不把管家应用的 ou_ 直接交给平台应用 token。@群内任意同租户应用机器人（不限于
botmux 机器人）用 --mention "bot:<机器人显示名>"，按完整名称精确匹配，找不到或重名
都会拒绝发送。Bot 提及仅支持 --chat-id 顶层发消息，不能与 --reply-to 同用。
正文默认按 Markdown 富文本 post 发送；--plain 严格退回原有纯文本编码（配置签名时仍沿用
原有 tag:text 正文 + 独立签名段）。裸 <at> 文本不会获得提及权限；授权的 --mention 仍正常生效。
重试结果不确定的发送时必须沿用同一个 --client-request-id，且不能修改正文、格式或目标。
--wait-ack 在飞书发送成功后轮询同机同 owner 目标 Bot daemon 的内存消费回执
（consumed/buffered/ignored/rejected/no_local_daemon/unconfirmed_timeout），
--wait-ack-timeout 取值 500..30000 毫秒（默认 10000）。回执只是附加观测：
即使 buffered 或超时，发送仍算成功并返回 messageId，切勿据此重发。
sessions 默认读本机所有 Bot；--all-machines 读同 owner 机器聚合，旧平台不支持时
明确降级为本机结果。--machine <id> 只查询指定远端机器，不用本机结果冒充。
session-messages 复用各所属 daemon 的标准只读 history，返回白名单、脱敏、有界页面。
snapshot / digest 一键汇总未结案看板事项与关联 Bot 会话，全程只读、0-Token；
默认仅本机，--all-machines 复用 sessions 聚合并在旧平台上明确降级。默认不访问
GitHub；只有显式 --include-pr 且事项挂了 pr=owner/repo#N 时才只读查询 PR 状态。
--stale-hours 默认 72；--message-preview-chars 默认 160，0 表示不读取消息预览。
`;

interface ParsedCommand {
  action: 'send-as-owner' | 'sessions' | 'session-messages' | 'snapshot' | 'digest';
  json: boolean;
  values: Map<string, string[]>;
  flags: Set<string>;
}

export interface StewardCommandDeps {
  resolveSession(): Promise<{ sessionId: string; ipcPort: number }>;
  post(ipcPort: number, sessionId: string, body: Record<string, unknown>, signal: AbortSignal): Promise<Response>;
  readFile(path: string): string;
  readStdin(): Promise<string>;
  newClientRequestId?(): string;
  write?(text: string): void;
  writeError?(text: string): void;
  timeoutMs?: number;
}

export const STEWARD_ACK_DEFAULT_TIMEOUT_MS = 10_000;
export const STEWARD_ACK_MIN_TIMEOUT_MS = 500;
export const STEWARD_ACK_MAX_TIMEOUT_MS = 30_000;
/** 在默认 IPC 发送等待之外，为回执轮询预留的客户端 headroom。 */
export const STEWARD_ACK_CLI_HEADROOM_MS = 10_000;

const VALUE_FLAGS = new Set([
  '--chat-id', '--reply-to', '--mention', '--text', '--content-file', '--client-request-id',
  '--machine', '--bot', '--status', '--query', '--session-id', '--limit',
  '--wait-ack-timeout',
  '--expect-binding-app', '--expect-binding-dir',
  '--view', '--stale-hours', '--message-preview-chars',
]);
const BOOL_FLAGS = new Set(['--thread', '--all-machines', '--include-pr', '--json', '--wait-ack', '--plain']);
const ACTION_FLAGS: Record<ParsedCommand['action'], { value: Set<string>; bool: Set<string> }> = {
  'send-as-owner': {
    value: new Set([
      '--chat-id', '--reply-to', '--mention', '--text', '--content-file', '--client-request-id',
      '--wait-ack-timeout', '--expect-binding-app', '--expect-binding-dir',
    ]),
    bool: new Set(['--thread', '--json', '--wait-ack', '--plain']),
  },
  sessions: {
    value: new Set(['--machine', '--bot', '--status', '--query']), bool: new Set(['--all-machines', '--json']),
  },
  'session-messages': {
    value: new Set(['--machine', '--session-id', '--limit']), bool: new Set(['--json']),
  },
  snapshot: {
    value: new Set(['--view', '--stale-hours', '--message-preview-chars']),
    bool: new Set(['--all-machines', '--include-pr', '--json']),
  },
  digest: {
    value: new Set(['--view', '--stale-hours', '--message-preview-chars']),
    bool: new Set(['--all-machines', '--include-pr', '--json']),
  },
};

function parse(argv: string[]): { ok: true; value: ParsedCommand } | { ok: true; help: true } | { ok: false; error: string } {
  const action = argv[0];
  if (!action || action === 'help' || action === '--help' || action === '-h') return { ok: true, help: true };
  if (action !== 'send-as-owner' && action !== 'sessions' && action !== 'session-messages'
    && action !== 'snapshot' && action !== 'digest') {
    return { ok: false, error: `未知子命令：${action}` };
  }
  const values = new Map<string, string[]>();
  const flags = new Set<string>();
  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--help' || arg === '-h') return { ok: true, help: true };
    if (!arg.startsWith('--')) return { ok: false, error: `${action} 不接受位置参数：${arg}` };
    const equal = arg.indexOf('=');
    const name = equal > 0 ? arg.slice(0, equal) : arg;
    if (BOOL_FLAGS.has(name)) {
      if (equal > 0) return { ok: false, error: `${name} 不接受值` };
      if (!ACTION_FLAGS[action].bool.has(name)) return { ok: false, error: `${action} 不接受 ${name}` };
      if (flags.has(name)) return { ok: false, error: `${name} 不能重复` };
      flags.add(name);
      continue;
    }
    if (!VALUE_FLAGS.has(name)) return { ok: false, error: `未知参数：${name}` };
    if (!ACTION_FLAGS[action].value.has(name)) return { ok: false, error: `${action} 不接受 ${name}` };
    const value = equal > 0 ? arg.slice(equal + 1) : argv[++index];
    if (value === undefined) return { ok: false, error: `${name} 需要一个值` };
    const list = values.get(name) ?? [];
    if (list.length && name !== '--mention' && name !== '--status') return { ok: false, error: `${name} 不能重复` };
    list.push(value);
    values.set(name, list);
  }
  return { ok: true, value: { action, json: flags.has('--json'), values, flags } };
}

function one(parsed: ParsedCommand, name: string): string | undefined {
  return parsed.values.get(name)?.[0];
}

class StewardArgumentError extends Error {}

const OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{1,125}$/;
const UNION_ID_RE = /^on_[A-Za-z0-9_-]{1,125}$/;
const USER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MENTION_SYNTAX = '--mention 需要 <on_union_id:name>、<user_id:name>、兼容格式 <ou_open_id:name> 或 <bot:机器人名>（ou_ 会先换算，失败即拒绝）';
const CLI_APP_ID_MENTION_SYNTAX = 'cli_ 是应用 app_id，不是租户 user_id；@机器人请改用 --mention bot:<机器人名>';
const BOT_MENTION_REPLY_UNSUPPORTED = 'bot: 提及仅支持 --chat-id 顶层发消息，不能与 --reply-to 同用';

function validUserId(value: string): boolean {
  return USER_ID_RE.test(value) && !value.startsWith('cli_');
}

function mentions(parsed: ParsedCommand): Array<{ name: string; openId?: string; unionId?: string; userId?: string; botName?: string }> {
  return (parsed.values.get('--mention') ?? []).map(spec => {
    if (spec.startsWith('bot:')) {
      const rawBotName = spec.slice('bot:'.length);
      const botName = rawBotName.trim();
      if (!botName || botName.length > 200 || /[\r\n\0]/.test(rawBotName)) throw new StewardArgumentError(MENTION_SYNTAX);
      return { botName, name: botName };
    }
    const colon = spec.indexOf(':');
    if (colon <= 0 || colon === spec.length - 1) throw new StewardArgumentError(MENTION_SYNTAX);
    const id = spec.slice(0, colon);
    const name = spec.slice(colon + 1);
    if (id.startsWith('cli_')) throw new StewardArgumentError(CLI_APP_ID_MENTION_SYNTAX);
    if (id.startsWith('ou_')) {
      if (!OPEN_ID_RE.test(id)) throw new StewardArgumentError(MENTION_SYNTAX);
      return { openId: id, name };
    }
    if (id.startsWith('on_')) {
      if (!UNION_ID_RE.test(id)) throw new StewardArgumentError(MENTION_SYNTAX);
      return { unionId: id, name };
    }
    if (!validUserId(id)) throw new StewardArgumentError(MENTION_SYNTAX);
    return { userId: id, name };
  });
}

async function requestBody(parsed: ParsedCommand, deps: StewardCommandDeps): Promise<Record<string, unknown>> {
  if (parsed.action === 'send-as-owner') {
    const textArg = one(parsed, '--text');
    const file = one(parsed, '--content-file');
    if (textArg !== undefined && file !== undefined) throw new Error('--text 与 --content-file 不能同时使用');
    let text: string;
    if (file !== undefined) text = file === '-' ? await deps.readStdin() : deps.readFile(file);
    else if (textArg !== undefined) text = textArg;
    else text = await deps.readStdin();
    if (!text.trim()) throw new Error('正文为空；请用 --text、--content-file 或 stdin 提供正文');
    const replyToMessageId = one(parsed, '--reply-to');
    const parsedMentions = mentions(parsed);
    if (replyToMessageId && parsedMentions.some(mention => mention.botName !== undefined)) {
      throw new StewardArgumentError(BOT_MENTION_REPLY_UNSUPPORTED);
    }
    const waitAck = parsed.flags.has('--wait-ack');
    let waitAckTimeoutMs: number | undefined;
    const timeoutRaw = one(parsed, '--wait-ack-timeout');
    if (timeoutRaw !== undefined) {
      if (!waitAck) {
        throw new StewardArgumentError('--wait-ack-timeout 仅在传入 --wait-ack 时有效');
      }
      if (!/^\d+$/.test(timeoutRaw)) {
        throw new StewardArgumentError(
          `--wait-ack-timeout 必须是 ${STEWARD_ACK_MIN_TIMEOUT_MS}..${STEWARD_ACK_MAX_TIMEOUT_MS} 的正整数毫秒`,
        );
      }
      const value = Number(timeoutRaw);
      if (!Number.isInteger(value)
        || value < STEWARD_ACK_MIN_TIMEOUT_MS || value > STEWARD_ACK_MAX_TIMEOUT_MS) {
        throw new StewardArgumentError(
          `--wait-ack-timeout 必须在 ${STEWARD_ACK_MIN_TIMEOUT_MS}..${STEWARD_ACK_MAX_TIMEOUT_MS} 毫秒之间`,
        );
      }
      waitAckTimeoutMs = value;
    }
    const expectedBindingApp = one(parsed, '--expect-binding-app');
    const expectedBindingDir = one(parsed, '--expect-binding-dir');
    if (!!expectedBindingApp !== !!expectedBindingDir) {
      throw new Error('--expect-binding-app 与 --expect-binding-dir 必须同时提供');
    }
    return {
      action: parsed.action,
      text,
      ...(one(parsed, '--chat-id') !== undefined ? { chatId: one(parsed, '--chat-id') } : {}),
      ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
      replyInThread: parsed.flags.has('--thread'),
      mentions: parsedMentions,
      ...(expectedBindingApp && expectedBindingDir ? {
        expectedBinding: { larkAppId: expectedBindingApp, workingDir: expectedBindingDir },
      } : {}),
      clientRequestId: one(parsed, '--client-request-id') ?? deps.newClientRequestId?.() ?? `steward:${randomUUID()}`,
      ...(parsed.flags.has('--plain') ? { plain: true } : {}),
      ...(waitAck ? { waitAck: true } : {}),
      ...(waitAckTimeoutMs !== undefined ? { waitAckTimeoutMs } : {}),
    };
  }
  if (parsed.action === 'sessions') {
    if (parsed.flags.has('--all-machines') && one(parsed, '--machine') !== undefined) {
      throw new Error('--all-machines 与 --machine 不能同时使用');
    }
    const statuses = (parsed.values.get('--status') ?? []).flatMap(value => value.split(',').map(item => item.trim()).filter(Boolean));
    return {
      action: parsed.action,
      allMachines: parsed.flags.has('--all-machines'),
      ...(one(parsed, '--machine') !== undefined ? { machineId: one(parsed, '--machine') } : {}),
      ...(one(parsed, '--bot') !== undefined ? { botAppId: one(parsed, '--bot') } : {}),
      ...(one(parsed, '--query') !== undefined ? { query: one(parsed, '--query') } : {}),
      ...(statuses.length ? { statuses } : {}),
    };
  }
  if (parsed.action === 'snapshot' || parsed.action === 'digest') {
    const rawView = one(parsed, '--view') ?? 'all';
    if (!isStewardSnapshotView(rawView)) throw new StewardArgumentError('--view 需要 all / active / waiting / decide / accept');
    const staleHours = normalizeStewardSnapshotInteger(
      one(parsed, '--stale-hours'),
      STEWARD_SNAPSHOT_DEFAULT_STALE_HOURS,
      STEWARD_SNAPSHOT_MAX_STALE_HOURS,
    );
    if (staleHours === undefined) throw new StewardArgumentError(`--stale-hours 需要 0-${STEWARD_SNAPSHOT_MAX_STALE_HOURS} 的整数`);
    const messagePreviewChars = normalizeStewardSnapshotInteger(
      one(parsed, '--message-preview-chars'),
      STEWARD_SNAPSHOT_DEFAULT_MESSAGE_PREVIEW_CHARS,
      STEWARD_SNAPSHOT_MAX_MESSAGE_PREVIEW_CHARS,
    );
    if (messagePreviewChars === undefined) {
      throw new StewardArgumentError(`--message-preview-chars 需要 0-${STEWARD_SNAPSHOT_MAX_MESSAGE_PREVIEW_CHARS} 的整数`);
    }
    return {
      action: 'snapshot',
      view: rawView,
      staleHours,
      allMachines: parsed.flags.has('--all-machines'),
      includePr: parsed.flags.has('--include-pr'),
      messagePreviewChars,
    };
  }
  if (!one(parsed, '--session-id')) throw new Error('session-messages 需要 --session-id <目标会话>');
  return {
    action: parsed.action,
    targetSessionId: one(parsed, '--session-id'),
    ...(one(parsed, '--machine') !== undefined ? { machineId: one(parsed, '--machine') } : {}),
    ...(one(parsed, '--limit') !== undefined ? { limit: one(parsed, '--limit') } : {}),
  };
}

function displayTime(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value) ? new Date(value).toISOString() : '-';
}

function printAckLine(ack: unknown, write: (text: string) => void): void {
  if (!ack || typeof ack !== 'object') return;
  const row = ack as Record<string, unknown>;
  const waited = typeof row.waitedMs === 'number' ? `${row.waitedMs}ms` : '-';
  const target = [row.botAppId, row.sessionId ? `session=${row.sessionId}` : undefined]
    .filter(Boolean).join(' ');
  switch (row.status) {
    case 'consumed':
      write(`✓ 目标 Bot 已消费回执：consumed${target ? `（${target}）` : ''} stage=${String(row.stage ?? 'unknown')}，${waited}\n`);
      return;
    case 'buffered':
      write(`⚠ 飞书已发送成功，但目标 Bot 仍在缓冲排队：buffered reason=${String(row.reason ?? 'unknown')}${target ? `（${target}）` : ''}，${waited}；发送本身成功，请勿重发\n`);
      return;
    case 'ignored':
    case 'rejected':
      write(`⚠ 目标 Bot 明确未消费：${String(row.status)} reason=${String(row.reason ?? 'unknown')}${target ? `（${target}）` : ''}，${waited}；消息已发出，请勿盲目重发\n`);
      return;
    case 'no_local_daemon':
      write(`… 本机未发现同 owner 在线目标 daemon（checkedDaemons=${String(row.checkedDaemons ?? 0)}），无法取得消费回执；消息已发送成功，${waited}\n`);
      return;
    case 'unconfirmed_timeout':
      write(`… ${waited} 内未观测到目标 daemon 的消费记录（checkedDaemons=${String(row.checkedDaemons ?? 0)}）；消息已发送且可能仍在处理，请勿因回执超时重发\n`);
      return;
    default:
      write(`… 消费回执状态未知：${String(row.status ?? 'unknown')}\n`);
  }
}

function printHuman(body: Record<string, unknown>, write: (text: string) => void): void {
  if (body.kind === 'steward_task_snapshot') {
    write(formatStewardSnapshot(body as unknown as StewardSnapshotDocument));
    return;
  }
  if (body.messageId) {
    write(`✓ 已以 owner 身份发送：${String(body.messageId)}${body.replayed === true ? '（幂等重放）' : ''}\n`);
    printAckLine(body.ack, write);
    return;
  }
  if (Array.isArray(body.sessions)) {
    for (const raw of body.sessions) {
      const row = raw as Record<string, unknown>;
      write([
        String(row.sessionId ?? ''), String(row.botName ?? row.botAppId ?? ''), String(row.status ?? ''),
        String(row.chatName ?? row.chatId ?? ''), String(row.title ?? ''),
        ...(row.machineId ? [`machine=${String(row.machineId)}`] : []),
      ].join('\t') + '\n');
    }
    write(`共 ${String(body.total ?? body.sessions.length)} 个会话${body.partial === true ? '（部分结果）' : ''}\n`);
    return;
  }
  if (Array.isArray(body.messages)) {
    for (const raw of body.messages) {
      const row = raw as Record<string, unknown>;
      write(`[${displayTime(row.createTime)}] ${String(row.senderName ?? row.senderId ?? row.senderType ?? 'unknown')} ${String(row.messageId ?? '')}\n${String(row.content ?? '')}\n\n`);
    }
    write(`共 ${String(body.total ?? body.messages.length)} 条消息${body.hasMore === true || body.truncated === true ? '；还有更早或被字节上限截断的内容' : ''}\n`);
  }
}

export function hasLegacySessionOwnerRecoveryHint(body: Record<string, unknown>): boolean {
  return body.error === 'owner_identity_unavailable' && body.reason === 'session_owner_unavailable';
}

export async function runStewardCommand(argv: string[], deps: StewardCommandDeps): Promise<number> {
  const write = deps.write ?? (text => process.stdout.write(text));
  const writeError = deps.writeError ?? (text => process.stderr.write(text));
  const parsed = parse(argv);
  if (!parsed.ok) {
    writeError(`botmux steward: ${parsed.error}\n\n${STEWARD_CLI_USAGE}`);
    return 2;
  }
  if ('help' in parsed) {
    write(STEWARD_CLI_USAGE);
    return 0;
  }
  const emit = (body: Record<string, unknown>, error = false): void => {
    if (parsed.value.json) write(`${JSON.stringify(body, null, 2)}\n`);
    else if (error) {
      const actionableHint = hasLegacySessionOwnerRecoveryHint(body)
        ? '\n当前管家会话未记录主人身份（常见于旧版创建的存量会话）；由主人本人在管家群直接发一条消息，或开启新会话，即可自动补齐。这不代表平台授权过期。'
        : body.error === 'mention_identity_unavailable'
        ? '\n提及的 ou_ 无法换算为 union_id；请改用同租户 user_id 或同开发商 on_ union_id。'
        : body.error === 'invalid_mentions' ? `\n${MENTION_SYNTAX}。`
          : body.error === 'mention_bot_not_found' ? '\n目标群没有完全同名的机器人；请核对 bot:<机器人显示名>。'
            : body.error === 'mention_bot_ambiguous' ? '\n目标群存在重名机器人，无法安全选择；请核对目标群或机器人名称。'
              : body.error === 'mention_bot_lookup_failed' ? '\n群机器人列表查询失败；不会降级为纯文本 @，请检查目标群与授权后重试。'
                : body.error === 'bot_mention_reply_unsupported' ? '\nBot 提及不能与 --reply-to 同用；请改用 --chat-id 顶层发消息。'
                  : body.error === 'chat_id_required' ? '\n请提供 --chat-id <oc_...> 或 --reply-to <om_...>；Bot 提及仅支持 --chat-id。' : '';
      writeError(`✗ ${String(body.error ?? 'steward_failed')}${body.authorizeUrl ? `\n授权页：${String(body.authorizeUrl)}` : ''}${body.outcomeUnknown ? '\n结果不确定；重试必须沿用同一个 --client-request-id。' : ''}${typeof body.clientRequestId === 'string' ? `\n幂等键：${body.clientRequestId}` : ''}${actionableHint}\n`);
    } else printHuman(body, write);
  };
  let body: Record<string, unknown>;
  try {
    body = await requestBody(parsed.value, deps);
  } catch (error) {
    if (error instanceof StewardArgumentError) writeError(`botmux steward: ${error.message}\n`);
    else writeError('botmux steward: 参数或正文读取失败；请检查参数、文件路径与正文内容。\n');
    return 2;
  }
  const requestId = parsed.value.action === 'send-as-owner' && typeof body.clientRequestId === 'string'
    && body.clientRequestId.length <= 256 && !/[\r\n\0]/.test(body.clientRequestId)
    ? body.clientRequestId : undefined;
  try {
    const session = await deps.resolveSession();
    // Wait-ack adds daemon-side polling after the send; extend the client
    // deadline by exactly that budget plus margin so a successful send is not
    // cut off before the receipt comes back.
    const baseTimeoutMs = deps.timeoutMs ?? STEWARD_IPC_TIMEOUT_MS;
    const ackTimeoutMs = body.waitAck === true
      ? (typeof body.waitAckTimeoutMs === 'number' ? body.waitAckTimeoutMs : STEWARD_ACK_DEFAULT_TIMEOUT_MS)
      : 0;
    const ipcTimeoutMs = body.waitAck === true
      ? baseTimeoutMs + ackTimeoutMs + STEWARD_ACK_CLI_HEADROOM_MS
      : baseTimeoutMs;
    const response = await deps.post(session.ipcPort, session.sessionId, body, AbortSignal.timeout(ipcTimeoutMs));
    const result = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok || result.ok !== true) {
      const validFailureVerdict = result.ok === false && typeof result.error === 'string';
      emit({
        ok: false,
        error: typeof result.error === 'string' ? result.error : `http_${response.status}`,
        status: response.status,
        ...(typeof result.reason === 'string' ? { reason: result.reason } : {}),
        ...(typeof result.authorizeUrl === 'string' ? { authorizeUrl: result.authorizeUrl } : {}),
        // A malformed/empty HTTP body is not a daemon verdict. For an owner
        // send the provider may already have accepted the POST, so fail
        // conservatively and require the same idempotency key on retry.
        ...(parsed.value.action === 'send-as-owner'
          && (result.outcomeUnknown === true || !validFailureVerdict) ? { outcomeUnknown: true } : {}),
        ...(result.providerAttempted === true ? { providerAttempted: true } : {}),
        ...(requestId ? { clientRequestId: requestId } : {}),
      }, true);
      return 1;
    }
    if (!parsed.value.json && typeof result.degraded === 'string' && result.kind !== 'steward_task_snapshot') {
      writeError(`⚠ 平台聚合不可用（${result.degraded}），以下仅为本机结果。\n`);
    }
    emit(result);
    return 0;
  } catch (error) {
    const code = error instanceof Error && /^[a-z][a-z0-9_:-]{0,127}$/.test(error.message)
      ? error.message : 'steward_ipc_unavailable';
    emit({
      ok: false, error: code,
      // No IPC verdict means the daemon may already have entered the provider
      // POST. Always retry an owner send with the original idempotency key.
      ...(parsed.value.action === 'send-as-owner' ? { outcomeUnknown: true } : {}),
      ...(requestId ? { clientRequestId: requestId } : {}),
    }, true);
    return 1;
  }
}
