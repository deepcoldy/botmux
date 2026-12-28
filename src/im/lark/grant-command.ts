/**
 * 群内授权元命令：`@bot /grant @user`、`@bot /revoke @user`。
 * 在 dispatcher 路由/spawn 之前拦截，仅 owner 可用。
 * 与 /introduce 不同：必须确认本 bot 被 @（多 bot 群防重复处理），
 * 且解析 target 时排除 bot 自身。
 */
import { getOwnerOpenId, getBotOpenId, getBot } from '../../bot-registry.js';
import { config } from '../../config.js';
import { isBotAdmin } from './grant-owner.js';
import { isBotMentioned, extractMessageTextForRouting, isKnownPeerBot, evaluateTalk } from './event-dispatcher.js';
import { stripLeadingMentions } from './message-parser.js';
import { buildGrantCard } from './card-builder.js';
import {
  beginGrantRequestPreparation,
  finishGrantRequestPreparation,
  hasNewerActiveGrantRequestPreparation,
  isGrantRequestPreparationCurrent,
  waitForGrantRequestPreparationChange,
  markPendingDelivered,
  clearPending,
  throttleReason,
  openPendingMultiIfCurrent,
  type GrantRequestPreparation,
} from './grant-pending.js';
import { revokeGrant, addAllowedChatGroup, removeAllowedChatGroup, chatQuotaKey, globalQuotaKey, getGrantExpiresAt } from '../../services/grant-store.js';
import { replyMessage, getUserProfile, findChatUserMember, listChatUserMembers } from './client.js';
import { getSessionGroup } from '../../services/session-groups-store.js';
import { truncateUtf16WellFormed } from '../../utils/unicode.js';
import { LARK_CARD_TEXT_FALLBACK_MAX_JSON_BYTES } from './card-text-fallback.js';
import { normalizeGrantTargetName, type GrantTarget, type GrantTargetIdentity } from './grant-target.js';
import { listObservedBots } from '../../services/observed-bots-store.js';
import { localeForBot, t, type Locale } from '../../i18n/index.js';
import { logger } from '../../utils/logger.js';
import {
  parseTargetsAfterCommand, isCommandTargetOnly, stripAllMentions,
  hasSelfTargetAfterCommand,
} from './mention-targets.js';
import { DEFAULT_GRANT_DURATION_MS, DEFAULT_GRANT_QUOTA, MAX_GRANT_QUOTA } from '../../services/grant-policy.js';
import { hasTriggeredMessage, markMessageTriggered } from '../../services/triggered-message-store.js';

export { stripAllMentions };

/** /grant|/revoke 的命令词匹配（带 \b 边界）。共享解析器见 mention-targets.ts。 */
const GRANT_CMD_PATTERN = /\/(?:grant|revoke)\b/i;

/**
 * receive 和 updated 都会进入本 handler；seen 只挡 receive 重投，不能挡跨事件执行。
 * 远程身份解析只用内存执行占位，成功后、任何持久副作用之前再同步写 triggered：这样
 * 查询途中退出不会留下「已执行但没有 pending/卡片」的假执行记录。一旦进入实际发卡阶段，
 * 即使出站结果不明也保留记录，避免重放替换 pending 或重复改授权。
 * 未点名本 bot / 未授权 / 参数无效的消息不占位，仍允许编辑补 @ 或修正后首次执行。
 */
function claimGrantCommand(larkAppId: string, messageId: string): boolean {
  if (hasTriggeredMessage(larkAppId, messageId)) return false;
  markMessageTriggered(larkAppId, messageId);
  return true;
}

type GrantExecution = {
  larkAppId: string;
  messageId: string;
  preparation: GrantRequestPreparation;
};
const grantCommandsInFlight = new Set<string>();

/** 同步占住消息，并在 grant-pending 的共享代次域登记所有目标；无 await。 */
function beginGrantExecution(larkAppId: string, chatId: string, messageId: string, targetIds: string[]): GrantExecution | undefined {
  const messageKey = `${larkAppId}:${messageId}`;
  if (grantCommandsInFlight.has(messageKey)) return undefined;
  const preparation = beginGrantRequestPreparation(larkAppId, chatId, targetIds, { recoverable: true });
  grantCommandsInFlight.add(messageKey);
  return { larkAppId, messageId, preparation };
}

function finishGrantExecution(execution: GrantExecution): void {
  grantCommandsInFlight.delete(`${execution.larkAppId}:${execution.messageId}`);
  finishGrantRequestPreparation(execution.preparation);
}

export function _resetGrantExecutionForTest(): void {
  grantCommandsInFlight.clear();
}

/** 取所有非本 bot 的【授权目标】（可以是真人，也可以是另一个 bot——
 *  授权 bot 走同一条路，命中后写本群 chatGrants，放行其在本群拉起 chat-scope 会话）。
 *  按 open_id 去重、保持 @ 顺序，支持一次 /grant @a @b、/revoke @a @b 批量处置。
 *
 *  **只取「命令词 /grant|/revoke 之后」出现的 @**：命令词之前的 @ 是「点名让哪个 bot 执行」
 *  （`@OperatorBot /grant @Grantee`），不是 grantee。否则 owner 一条 `@Claude @Codex /grant`
 *  把两个操作 bot 都前导 @ 了，每个 daemon 会把「另一个 bot」当成目标 → 两 bot 互相授权
 *  （实测 bug）。位置过滤仅在能拿到位置信息（text 形态的 key / post 的节点序）时生效；
 *  纯 mentions 的合成消息（无 content.text）退回历史「全部非本 bot」行为。
 *  实现在 mention-targets.ts（与 /invite 共享）。 */
export function parseGrantTargets(message: any, botOpenId: string | undefined): Array<{ openId: string; name: string; appId?: string }> {
  // /grant 只接受 open_id 主体（授权对象是人 / 群内 bot）。共享解析器现在也收
  // app_id-only 的 mention（/invite 拉群外 bot 用），但那种目标对授权无意义且过去
  // 就被 mentionOpenId 直接 drop——过滤掉 openId 为空的项，保持授权主体不变。
  // 双 open_id+app_id 的 appId 是权威 bot 证据，只供卡片身份/observed 登记使用。
  return parseTargetsAfterCommand(message, botOpenId, GRANT_CMD_PATTERN)
    .filter(t => t.openId)
    .map(t => ({ openId: t.openId, name: t.name, ...(t.appId ? { appId: t.appId } : {}) }));
}

/**
 * 命令词之后是否存在**任何**目标 mention（含 app_id-only 的群外/协作 bot）。
 * parseGrantTargets 会把 app_id-only 目标 .filter 掉，于是 `@OperatorBot /grant
 * @OtherBot(app_id-only)` 在 operator daemon 里 targets 会变空 → 若据此走裸 /grant
 * 整群授权分支 = 提权（owner 本意是授权某个 bot，却误对全群开放 talk）。用未过滤的
 * raw 解析识别「指了目标但都不可按 open_id 授权」，让 handler fail closed 回 usage。
 */
export function hasAnyTargetMention(message: any, botOpenId: string | undefined): boolean {
  return parseTargetsAfterCommand(message, botOpenId, GRANT_CMD_PATTERN).length > 0;
}

/**
 * 命令词之后是否存在「身份无法映射」的 post 占位目标（at.user_id 是 @_user_N
 * 但 message.mentions 里找不到对应身份）。混合形态（一个已解析、一个未解析）下
 * 不能只授权已解析的那个而静默丢掉未解析目标——owner 会以为多人都已授权。
 * 与 /invite 的 unresolved 守卫一致：整条命令 fail closed 回 usage。
 */
export function hasUnresolvedTargetMention(message: any, botOpenId: string | undefined): boolean {
  return parseTargetsAfterCommand(message, botOpenId, GRANT_CMD_PATTERN).some(t => t.unresolved === true);
}

/** 取第一个非本 bot 的目标（单目标场景的便捷封装）。 */
export function parseGrantTarget(message: any, botOpenId: string | undefined): { openId: string; name: string; appId?: string } | undefined {
  return parseGrantTargets(message, botOpenId)[0];
}

export type ParseGrantQuotaResult =
  | { ok: true; quota?: number }
  | { ok: false; reason?: 'out_of_range' };

/**
 * 解析 `/grant @x [N]` 里可选的消息额度 N。`text` 已 stripLeadingMentions（去开头 @bot），
 * 这里把剩余所有 `@<name>` mention 也剥掉，剩下应只是 `/grant` 或 `/grant <token>`。
 * N 必须是唯一尾部 1–MAX_GRANT_QUOTA 整数 token；0 / 负数 / 小数 / 多余尾巴 → `{ ok: false }`，
 * 超过 MAX_GRANT_QUOTA → `{ ok: false, reason: 'out_of_range' }`（避免后续静默夹取）。
 */
export function parseGrantQuota(text: string, mentions: any[]): ParseGrantQuotaResult {
  const mm = /^\/grant(?:\s+(\S+))?$/i.exec(stripAllMentions(text, mentions));
  if (!mm) return { ok: false };                 // 多余尾巴 / 解析不出
  const tok = mm[1];
  if (tok === undefined) return { ok: true, quota: undefined };  // 无数字
  if (!/^\d+$/.test(tok)) return { ok: false };  // 负号 / 小数 / 非数字
  const n = Number(tok);
  if (n <= 0) return { ok: false };              // \d+ 已保证整数，仅需挡 0
  if (!Number.isSafeInteger(n) || n > MAX_GRANT_QUOTA) {
    return { ok: false, reason: 'out_of_range' };
  }
  return { ok: true, quota: n };
}

function formatGrantRemainingTime(remainingMs: number, loc: Locale): string {
  if (remainingMs < 60_000) {
    return t('cmd.grant.list_expires_lt1m', undefined, loc);
  }
  const totalMinutes = Math.floor(remainingMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const mins = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(loc === 'en' ? `${days}d` : `${days} 天`);
  if (hours > 0) parts.push(loc === 'en' ? `${hours}h` : `${hours} 小时`);
  if (mins > 0 && days === 0) parts.push(loc === 'en' ? `${mins}m` : `${mins} 分钟`);
  return t('cmd.grant.list_expires_in', { duration: parts.join(' ') }, loc);
}

const GRANT_LIST_PROFILE_CONCURRENCY = 4;

/** 汇总本 bot 在当前群及全局的生效中对话授权（过滤已过期条目），供 `@bot /grant list` 回复。 */
export async function formatGrantListSummary(
  larkAppId: string,
  chatId: string | undefined,
  loc: Locale,
  now: number = Date.now(),
): Promise<string> {
  const botConfig = getBot(larkAppId).config;
  const wholeChatEnabled = Boolean(chatId && botConfig.allowedChatGroups?.includes(chatId));
  const quotaState = botConfig.quotaState ?? {};

  type ActiveGrantRow = { openId: string; quota?: { limit: number; used: number }; expiresAt?: number; sourceDm?: boolean };
  const collectActive = (ids: readonly string[], keyOf: (openId: string) => string): ActiveGrantRow[] => {
    const seen = new Set<string>();
    const rows: ActiveGrantRow[] = [];
    for (const openId of ids) {
      if (!openId || seen.has(openId)) continue;
      seen.add(openId);
      const key = keyOf(openId);
      const expiresAt = getGrantExpiresAt(larkAppId, key);
      if (expiresAt !== undefined && (!Number.isFinite(expiresAt) || expiresAt <= now)) continue;
      rows.push({ openId, quota: quotaState[key], expiresAt });
    }
    return rows;
  };

  const directChat = chatId
    ? collectActive(botConfig.chatGrants?.[chatId] ?? [], openId => chatQuotaKey(chatId, openId))
    : [];
  const sessionGroup = chatId ? getSessionGroup(chatId) : undefined;
  const inheritsSourceGrant = sessionGroup?.originReason === 'chatGrant' || sessionGroup?.originReason === 'globalGrant';
  const sourceChatId = inheritsSourceGrant ? sessionGroup?.originChatId : undefined;
  const sourceOwnerOpenId = inheritsSourceGrant ? sessionGroup?.ownerOpenId : undefined;
  // 会话群只继承群主本人在来源私聊的那一条授权；来源私聊里的其他授权人与本群无关。
  const inheritedChat = sourceChatId && sourceOwnerOpenId
    && botConfig.chatGrants?.[sourceChatId]?.includes(sourceOwnerOpenId)
    ? collectActive([sourceOwnerOpenId], openId => chatQuotaKey(sourceChatId, openId))
      .map(row => ({ ...row, sourceDm: true }))
    : [];
  const activeChat = [...directChat, ...inheritedChat];
  const activeGlobal = collectActive(botConfig.globalGrants ?? [], openId => globalQuotaKey(openId));

  const observedByOpenId = new Map<string, string>();
  if (chatId) {
    try {
      for (const bot of listObservedBots(config.session.dataDir, larkAppId, chatId)) {
        const name = normalizeGrantTargetName(bot.name, bot.openId);
        if (name) observedByOpenId.set(bot.openId, name);
      }
    } catch { /* best-effort observed name lookup */ }
  }

  // 当前群成员名单只翻页一次并复用；超过 2000 人或权限不足时按无名单降级，
  // 绝不再对每个 open_id 分别调用 findChatUserMember 重扫同一个群。
  const memberOpenIds = new Set<string>();
  const memberNameByOpenId = new Map<string, string>();
  if (chatId) {
    try {
      for (const member of await listChatUserMembers(larkAppId, chatId)) {
        memberOpenIds.add(member.openId);
        const name = normalizeGrantTargetName(member.name, member.openId);
        if (name) memberNameByOpenId.set(member.openId, name);
      }
    } catch { /* best-effort shared roster lookup */ }
  }

  // 资料接口只补名册外的全局授权，使用无依赖的小并发池，避免一次清单造成请求洪峰。
  const globalOutsideRoster = [...new Set(activeGlobal.map(row => row.openId))]
    .filter(openId => !memberOpenIds.has(openId));
  const profileNameByOpenId = new Map<string, string>();
  let nextProfileIndex = 0;
  const profileWorkers = Array.from(
    { length: Math.min(GRANT_LIST_PROFILE_CONCURRENCY, globalOutsideRoster.length) },
    async () => {
      while (nextProfileIndex < globalOutsideRoster.length) {
        const openId = globalOutsideRoster[nextProfileIndex++]!;
        const profile = await getUserProfile(larkAppId, openId).catch(() => null);
        const name = normalizeGrantTargetName(profile?.name, openId);
        if (name) profileNameByOpenId.set(openId, name);
      }
    },
  );
  await Promise.all(profileWorkers);

  const allOpenIds = [...new Set([...activeChat.map(r => r.openId), ...activeGlobal.map(r => r.openId)])];
  const resolvedNames = new Map<string, string>(allOpenIds.map(openId => {
    const name = memberNameByOpenId.get(openId) ?? profileNameByOpenId.get(openId) ?? observedByOpenId.get(openId);
    return [openId, name ? `${name} (${openId})` : openId];
  }));

  const renderRow = (row: ActiveGrantRow): string => {
    const resolvedTarget = resolvedNames.get(row.openId) ?? row.openId;
    const target = row.sourceDm
      ? t('cmd.grant.list_source_dm', { target: resolvedTarget }, loc)
      : resolvedTarget;
    const quota = row.quota
      ? t('cmd.grant.list_quota_remaining', { remaining: Math.max(0, row.quota.limit - row.quota.used), limit: row.quota.limit }, loc)
      : t('cmd.grant.list_quota_unlimited', undefined, loc);
    const expiry = typeof row.expiresAt === 'number'
      ? formatGrantRemainingTime(row.expiresAt - now, loc)
      : t('cmd.grant.list_expiry_permanent', undefined, loc);
    return t('cmd.grant.list_item', { target, quota, expiry }, loc);
  };

  const lines: string[] = [
    t('cmd.grant.list_header', undefined, loc),
    t(wholeChatEnabled ? 'cmd.grant.list_whole_chat_on' : 'cmd.grant.list_whole_chat_off', undefined, loc),
  ];

  if (activeChat.length === 0) {
    lines.push(t('cmd.grant.list_chat_empty', undefined, loc));
  } else {
    lines.push(t('cmd.grant.list_chat_header', { count: activeChat.length }, loc));
    for (const row of activeChat) lines.push(renderRow(row));
  }

  if (activeGlobal.length === 0) {
    lines.push(t('cmd.grant.list_global_empty', undefined, loc));
  } else {
    lines.push(t('cmd.grant.list_global_header', { count: activeGlobal.length }, loc));
    for (const row of activeGlobal) lines.push(renderRow(row));
  }

  return lines.join('\n');
}

function grantListJsonBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify({ text }), 'utf8');
}

/** 按飞书 text 消息的真实 JSON 线格式预算分段；chunks.join('') 与原清单逐字一致。 */
function splitGrantListSummary(
  summary: string,
  maxJsonBytes: number = LARK_CARD_TEXT_FALLBACK_MAX_JSON_BYTES,
): string[] {
  if (!summary) return [];
  const lines = summary.split('\n');
  const pieces = lines.map((line, index) => `${line}${index < lines.length - 1 ? '\n' : ''}`);
  const chunks: string[] = [];
  let current = '';
  for (const initialPiece of pieces) {
    let piece = initialPiece;
    if (grantListJsonBytes(current + piece) <= maxJsonBytes) {
      current += piece;
      continue;
    }
    if (current) {
      chunks.push(current);
      current = '';
    }
    while (grantListJsonBytes(piece) > maxJsonBytes) {
      let lo = 0;
      let hi = piece.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        const candidate = truncateUtf16WellFormed(piece, mid);
        if (grantListJsonBytes(candidate) <= maxJsonBytes) lo = mid;
        else hi = mid - 1;
      }
      const prefix = truncateUtf16WellFormed(piece, lo);
      if (!prefix) throw new RangeError('maxJsonBytes must fit at least one character');
      chunks.push(prefix);
      piece = piece.slice(prefix.length);
    }
    current = piece;
  }
  if (current) chunks.push(current);
  return chunks;
}

/**
 * 本 bot 是否「只是作为 /grant、/revoke 的目标」被 @（@ 出现在命令词之后），
 * 而不是被前导 @ 点名执行命令的操作 bot。命中（仅目标）返回 true，调用方应静默放手——
 * 否则异主目标 bot 会误回 owner_only、同主目标 bot 会把自己剔空后误开整群授权。
 * 实现细节（text/post 双形态、key 前缀歧义规避、open_id + app_id 双判据）见 mention-targets.ts。
 * botAppId（本 bot larkAppId）让 guard 也认 app_id 形态的本 bot @（协作 bot 常以 app_id 被 @）。
 */
export function isGrantTargetOnly(message: any, botOpenId: string | undefined, botAppId?: string): boolean {
  return isCommandTargetOnly(message, botOpenId, GRANT_CMD_PATTERN, botAppId);
}

/** /grant 的 mentions 自带展示名；身份仍以真人来源优先，避免历史 observed 污染把真人压成 bot。
 *  所有远端读取都是 best-effort：41050/缺 im:chat/翻页失败只得到 unknown，不改变授权语义。 */
async function resolveGrantTargetForCard(
  larkAppId: string,
  chatId: string,
  target: { openId: string; name: string; appId?: string },
): Promise<GrantTarget> {
  let observedName: string | undefined;
  let observed = false;
  try {
    const entry = listObservedBots(config.session.dataDir, larkAppId, chatId)
      .find(bot => bot.openId === target.openId);
    observed = entry !== undefined;
    observedName = normalizeGrantTargetName(entry?.name, target.openId);
  } catch { /* best-effort identity/name resolution */ }
  let name = normalizeGrantTargetName(target.name, target.openId) ?? observedName;
  let identity: GrantTargetIdentity = 'unknown';

  const profile = await getUserProfile(larkAppId, target.openId).catch(() => null);
  if (profile) {
    identity = 'human';
    name ??= normalizeGrantTargetName(profile.name, target.openId);
  }
  if (identity === 'unknown') {
    const member = await findChatUserMember(larkAppId, chatId, target.openId).catch(() => null);
    if (member) {
      identity = 'human';
      name ??= normalizeGrantTargetName(member.name, target.openId);
    }
  }
  let knownPeer = false;
  try {
    knownPeer = isKnownPeerBot(config.session.dataDir, larkAppId, target.openId);
  } catch { /* best-effort identity/name resolution */ }
  if (identity === 'unknown' && (target.appId || observed || knownPeer)) {
    identity = 'bot';
  }
  return { openId: target.openId, ...(name ? { name } : {}), identity };
}

/** 返回 true 表示已拦截（不再进入路由/spawn）。 */
export async function tryHandleGrantCommand(
  larkAppId: string, message: any, senderOpenId: string | undefined,
): Promise<boolean> {
  const rawText = extractMessageTextForRouting(message);
  if (!rawText) return false;
  // 先 strip 掉开头的 @<mention>（含本 bot），否则 `@bot /grant @x` 解析后是
  // `@Claude /grant @x`，正则匹配不到。与 /introduce 同款处理。
  const text = stripLeadingMentions(rawText.trim(), message?.mentions ?? []);
  const isGrant = /^\/grant(\s|$)/i.test(text);
  const isRevoke = /^\/revoke(\s|$)/i.test(text);
  if (!isGrant && !isRevoke) return false;

  // 本 bot 只是作为 /grant、/revoke 的【目标】被 @（`@OperatorBot /grant @ThisBot`，
  // 常见于 owner 用 `/grant @bot` 授权另一个 bot 在本群协作）→ 这条命令是发给前导 @ 的
  // 操作 bot 的，本 bot 的 daemon 必须放手：既不能回 owner_only（异主 bot 会误报「仅 owner
  // 可使用 /grant」），也不能把自己从 targets 剔空后误判成裸 /grant 给整群开授权。
  if (isGrantTargetOnly(message, getBotOpenId(larkAppId), larkAppId)) {
    logger.debug(`[grant:${larkAppId}] ignoring /grant|/revoke where this bot is only a target`);
    return true;  // 拦截（不喂 CLI），但不回复、不改授权——命令属于操作 bot
  }

  // 多 bot 群：必须明确 @ 当前 bot 才由本 daemon 处理；否则吞掉（不喂 CLI）。
  if (!isBotMentioned(larkAppId, message, senderOpenId)) return true;

  const loc = localeForBot(larkAppId);
  const revokeReasonText = (reason: string): string => reason === 'identity_unresolved'
    ? t('cmd.revoke.reason_identity_unresolved', undefined, loc)
    : reason;
  const messageId = message.message_id;
  const chatId = message.chat_id;

  // owner / admin 强闸门
  const owner = getOwnerOpenId(larkAppId);
  if (!senderOpenId || !isBotAdmin(larkAppId, senderOpenId)) {
    await replyMessage(larkAppId, messageId, t(isGrant ? 'cmd.grant.owner_only' : 'cmd.revoke.owner_only', undefined, loc))
      .catch(err => logger.debug(`grant owner_only reply failed: ${err}`));
    return true;
  }

  const targets = parseGrantTargets(message, getBotOpenId(larkAppId));

  // 任一命令后目标的真实身份映射不到（post 占位 key 在 mentions 里缺失）→ 整条命令
  // fail closed 回 usage：既不写占位 key 授权，也不在混合形态下静默漏掉未解析目标。
  if (hasUnresolvedTargetMention(message, getBotOpenId(larkAppId))) {
    await replyMessage(larkAppId, messageId, t(isGrant ? 'cmd.grant.usage' : 'cmd.revoke.usage', undefined, loc))
      .catch(err => logger.debug(`grant unresolved-target guard reply failed: ${err}`));
    return true;
  }

  // 无 @目标（裸 `/grant`、`/grant all`、`/grant list`、裸 `/revoke`）
  if (targets.length === 0) {
    // fail closed：命令后其实**有**目标 mention，只是都是 app_id-only（群外/协作 bot，
    // 被 parseGrantTargets .filter 掉）→ owner 本意是授权某个 bot，绝不能退化成「对全群
    // 开放 talk」的整群授权（operator daemon 视角的提权）。回 usage，明确不按 app_id 授权。
    if (hasAnyTargetMention(message, getBotOpenId(larkAppId))) {
      await replyMessage(larkAppId, messageId, t(isGrant ? 'cmd.grant.usage' : 'cmd.revoke.usage', undefined, loc))
        .catch(err => logger.debug(`grant app-id-target guard reply failed: ${err}`));
      return true;
    }
    // `@本Bot /grant @本Bot`（前导 @ 是操作 bot、命令后唯一目标也是自己）：尾部 self 被
    // parseTargetsAfterCommand 按 self 过滤掏空，hasAnyTargetMention 也看不到，若继续会被当成
    // 裸 /grant 打开整群 talk（提权）。这是定向命令而非裸命令，fail closed 回 usage。
    // `@其他Bot /grant @本Bot` 的 target-only 静默让路已在上方 isGrantTargetOnly 提前返回，不受影响。
    if (hasSelfTargetAfterCommand(message, getBotOpenId(larkAppId), GRANT_CMD_PATTERN, larkAppId)) {
      await replyMessage(larkAppId, messageId, t(isGrant ? 'cmd.grant.usage' : 'cmd.revoke.usage', undefined, loc))
        .catch(err => logger.debug(`grant self-target guard reply failed: ${err}`));
      return true;
    }
    const rest = stripAllMentions(text, message?.mentions ?? []).replace(/^\/(grant|revoke)\b/i, '').trim();
    // `@bot /grant list`：查询本 bot 在当前群及全局的生效中对话授权（只读，不占 triggered 墓碑）。
    if (isGrant && rest.toLowerCase() === 'list') {
      const summary = await formatGrantListSummary(larkAppId, chatId, loc);
      const chunks = splitGrantListSummary(summary);
      let deliveryFailed = false;
      for (const chunk of chunks) {
        try {
          await replyMessage(larkAppId, messageId, chunk);
        } catch (err) {
          deliveryFailed = true;
          logger.debug(`grant list reply failed: ${err}`);
          break;
        }
      }
      if (deliveryFailed) {
        // 首选清单被拒（尤其 230025）时，至少让管理员看到一条脱敏失败回执；
        // 回复通道本身也失败时只记录日志，不能循环重试放大故障。
        await replyMessage(larkAppId, messageId, t('cmd.grant.list_send_failed', undefined, loc))
          .catch(err => logger.warn(`grant list failure notice failed: ${err}`));
      }
      return true;
    }
    if (!chatId) {
      await replyMessage(larkAppId, messageId, t(isGrant ? 'cmd.grant.usage' : 'cmd.revoke.usage', undefined, loc))
        .catch(err => logger.debug(`grant usage reply failed: ${err}`));
      return true;
    }
    // 无 @目标时只接受"整群"意图：精确 `/grant`（空尾巴）或 `/grant all`。带其它 token
    // （如漏用原生 @ 直接打纯文本名字 `/grant 张三`，或漏 @ 只写数字 `/grant 5`）绝不当成整群
    // 授权打开 talk，返回明确的「请使用 @」用法指引，避免混淆成额度格式错误。
    if (rest !== '' && rest.toLowerCase() !== 'all') {
      await replyMessage(larkAppId, messageId, t(isGrant ? 'cmd.grant.missing_mention' : 'cmd.revoke.usage', undefined, loc))
        .catch(err => logger.debug(`grant no-target guard reply failed: ${err}`));
      return true;
    }
    if (!claimGrantCommand(larkAppId, messageId)) return true;
    let txt: string;
    if (isGrant) {
      const r = await addAllowedChatGroup(larkAppId, chatId);
      txt = !r.ok
        ? t('cmd.grant.chat_failed', { reason: r.reason }, loc)
        : r.created ? t('cmd.grant.chat_done', undefined, loc) : t('cmd.grant.chat_already', undefined, loc);
    } else {
      const r = await removeAllowedChatGroup(larkAppId, chatId);
      txt = !r.ok
        ? r.reason === 'would_open_bot'
          ? t('cmd.revoke.chat_would_open', undefined, loc)
          : t('cmd.revoke.chat_failed', { reason: r.reason }, loc)
        : r.removed ? t('cmd.revoke.chat_done', undefined, loc) : t('cmd.revoke.chat_none', undefined, loc);
    }
    await replyMessage(larkAppId, messageId, txt)
      .catch(err => logger.debug(`grant whole-chat reply failed: ${err}`));
    logger.info(`[grant:${larkAppId}] ${isGrant ? 'grant' : 'revoke'} whole-chat ${chatId}`);
    return true;
  }

  if (isRevoke) {
    if (!claimGrantCommand(larkAppId, messageId)) return true;
    // 逐个撤销，单目标沿用原文案，多目标合并成一条「撤销结果」清单。
    const lines: string[] = [];
    for (const tgt of targets) {
      const r = await revokeGrant(larkAppId, chatId, tgt.openId);
      if (!r.ok) {
        if (targets.length === 1) {
          lines.push(r.reason === 'would_open_bot'
            ? t('cmd.revoke.would_open', undefined, loc)
            : t('cmd.revoke.failed', { reason: revokeReasonText(r.reason) }, loc));
        } else {
          lines.push(r.reason === 'would_open_bot'
            ? t('cmd.revoke.multi_would_open', { name: tgt.name }, loc)
            : t('cmd.revoke.multi_failed', { name: tgt.name, reason: revokeReasonText(r.reason) }, loc));
        }
        continue;
      }
      // 会话群里群主的实际授权来自来源 DM 的 chatGrant 或 globalGrant；
      // evaluateSessionGroupTalk 会实时复查来源 DM chatGrant（global 撤销后的兜底），
      // 故两种 provenance 都要一并撤销来源 DM 那一条（只动群主本人）。
      const sg = getSessionGroup(chatId);
      let sourceChatRemoved = false;
      let sourceErrorReason: string | undefined;
      if ((sg?.originReason === 'chatGrant' || sg?.originReason === 'globalGrant')
        && sg.originChatId && sg.originChatId !== chatId
        && sg.ownerOpenId === tgt.openId) {
        const src = await revokeGrant(larkAppId, sg.originChatId, tgt.openId);
        if (src.ok) {
          sourceChatRemoved = src.removed.chat;
        } else {
          sourceErrorReason = src.reason;
          logger.warn(`[grant:${larkAppId}] source chat grant revoke failed chat=${sg.originChatId} ${tgt.openId} reason=${src.reason}`);
        }
      }
      const scope = `${r.removed.chat ? t('cmd.revoke.scope_chat', undefined, loc) : ''}${sourceChatRemoved ? t('cmd.revoke.scope_source_chat', undefined, loc) : ''}${r.removed.globalTalk ? t('cmd.revoke.scope_global_talk', undefined, loc) : ''}${r.removed.global ? t('cmd.revoke.scope_global', undefined, loc) : ''}`.trim()
        || t('cmd.revoke.scope_none', undefined, loc);
      if (sourceErrorReason) {
        // 来源撤销失败时不能只报当前群结果：来源授权残留会让群主继续在会话群发言。
        const reasonText = sourceErrorReason === 'would_open_bot'
          ? t('cmd.revoke.reason_would_open', undefined, loc)
          : revokeReasonText(sourceErrorReason);
        lines.push(targets.length === 1
          ? t('cmd.revoke.source_failed', { name: tgt.name, scope, reason: reasonText }, loc)
          : t('cmd.revoke.multi_source_failed', { name: tgt.name, scope, reason: reasonText }, loc));
        continue;
      }
      lines.push(targets.length === 1
        ? t('cmd.revoke.done', { name: tgt.name, scope }, loc)
        : t('cmd.revoke.multi_ok', { name: tgt.name, scope }, loc));
    }
    const txt = targets.length === 1
      ? lines[0]
      : `${t('cmd.revoke.multi_header', undefined, loc)}\n${lines.join('\n')}`;
    await replyMessage(larkAppId, messageId, txt)
      .catch(err => logger.debug(`revoke reply failed: ${err}`));
    logger.info(`[grant:${larkAppId}] revoke ${targets.length} target(s) in ${chatId}`);
    return true;
  }

  // 解析可选额度：`/grant @x 5`（多目标时对每人各 N 条）。显式数字恒生效；
  // 无数字优先取 per-bot 覆盖值，未配置时使用卡片内置 3 条。
  const pq = parseGrantQuota(text, message?.mentions ?? []);
  if (!pq.ok) {
    const key = pq.reason === 'out_of_range' ? 'cmd.grant.quota_out_of_range' : 'cmd.grant.bad_quota';
    await replyMessage(larkAppId, messageId, t(key, { max: MAX_GRANT_QUOTA }, loc))
      .catch(err => logger.debug(`grant quota error reply failed: ${err}`));
    return true;
  }
  const botConfig = getBot(larkAppId).config;
  const quota = pq.quota ?? botConfig.messageQuota?.defaultLimit ?? DEFAULT_GRANT_QUOTA;
  const durationMs = botConfig.grantDefaultDurationMs ?? DEFAULT_GRANT_DURATION_MS;

  if (hasTriggeredMessage(larkAppId, messageId)) return true;
  const targetIds = targets.map(tgt => tgt.openId);
  const execution = beginGrantExecution(larkAppId, chatId, messageId, targetIds);
  if (!execution) return true;
  try {
    // 只读解析期间不占 durable triggered；共享代次覆盖 /grant、自助/ask 开卡及 approve/deny。
    const cardTargets = await Promise.all(targets.map(target => resolveGrantTargetForCard(larkAppId, chatId, target)));
    // 已被取代但最新发起方仍活跃时，保留当前已解析参数作为 completed standby，等待其结果；
    // 新卡失败会把代次交还并唤醒，成功送达/处置则这里退休并写 durable 墓碑。
    while (!isGrantRequestPreparationCurrent(execution.preparation)) {
      if (!hasNewerActiveGrantRequestPreparation(execution.preparation)) {
        if (!claimGrantCommand(larkAppId, messageId)) return true;
        // 多目标批次被较新的单目标卡覆盖时仍不自动拆卡，但必须点名仍未授权、也没有新卡的目标。
        const uncoveredNames = cardTargets
          .filter(target => !evaluateTalk(larkAppId, chatId, target.openId).allowed
            && throttleReason(larkAppId, chatId, target.openId) === null)
          .map(target => target.name ?? target.openId);
        if (uncoveredNames.length > 0) {
          await replyMessage(larkAppId, messageId, t('cmd.grant.superseded_unfinished', {
            names: uncoveredNames.join('、'),
          }, loc)).catch(err => logger.debug(`grant superseded warning failed: ${err}`));
        }
        return true;
      }
      await waitForGrantRequestPreparationChange(execution.preparation);
    }
    // 最终代次检查、durable claim、openPending 在同一个无 await 区段；任一目标过期即整卡放弃。
    // 被淘汰的旧消息保留 triggered 墓碑，防止重启/重投后又变成最新申请。
    if (!claimGrantCommand(larkAppId, messageId)) return true;
    const nonce = openPendingMultiIfCurrent(
      execution.preparation,
      quota,
      undefined,
      durationMs,
    );
    if (!nonce) return true;
    const card = buildGrantCard(
      {
        ownerOpenId: senderOpenId ?? owner!,
        targets: cardTargets,
        chatId,
        nonce,
        mode: 'owner',
        quota,
        durationMs,
      },
      loc,
    );
    await replyMessage(larkAppId, messageId, card, 'interactive')
      // 卡已送达才落盘：daemon 重启后 owner 照样能点这张卡；若发送期间被更新卡淘汰，nonce 不匹配不会复活旧 pending。
      .then(() => markPendingDelivered(larkAppId, chatId, targetIds, nonce))
      .catch(err => {
        // owner 发卡失败也必须走 nonce 回滚，唤醒被它压制的旧 standby；不能只记录日志。
        for (const target of targetIds) clearPending(larkAppId, chatId, target, nonce);
        logger.debug(`grant card reply failed: ${err}`);
      });
    logger.info(`[grant:${larkAppId}] owner /grant card for ${targets.length} target(s) in ${chatId}`);
    return true;
  } finally {
    finishGrantExecution(execution);
  }
}
