/**
 * 群内授权：全局 allowedUsers（含 email 形式条目，bots.json）+ per-user talk 授权
 * （chatGrants / globalGrants 及其额度、有效期，持久层见 grant-state-store.ts）。
 * 授权状态的每次读改写都是一个事务（mutateGrantState），内存缓存按提交的操作回放同步；
 * /revoke 跨 allowedUsers 与授权两类数据，走 mutateBotEntryAndGrantState。
 */
import { getBot, getOwnerOpenId, publishAllowedUsersResolution } from '../bot-registry.js';
import { republishResolvedAllowedUsersDescriptor } from '../bot-registry.js';
import { botHasConfiguredAllowlist } from '../core/bot-allowlist.js';
import { rmwBotEntry } from './config-store.js';
import { mutateBotEntryAndGrantState, mutateGrantState } from './grant-state-store.js';
import { objectGrantTx, parseGrantKey, type GrantTx } from './grant-state.js';
import { config } from '../config.js';
import { resolveAllowedUsersWithMap, type EntryResolveStatus } from '../im/lark/client.js';
import { applyAllowedUsersResolve } from '../utils/allowed-users-apply.js';
import { readAllowedUsersResolveCache, writeAllowedUsersResolveCache } from '../utils/allowed-users-cache.js';
import { logger } from '../utils/logger.js';

type Fail = { ok: false; reason: string };

const INVALID_GRANT_ID_CHAR_RE = /[\s\x00-\x1f\x7f]/;

function isPrototypeKey(value: string): boolean {
  return value === '__proto__'
    || value === 'constructor'
    || value === 'prototype'
    || Object.prototype.hasOwnProperty.call(Object.prototype, value);
}

function isValidGrantIdentifier(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && !INVALID_GRANT_ID_CHAR_RE.test(value)
    && !value.includes(':')
    && !isPrototypeKey(value);
}

function isValidQuotaArg(quota: unknown): quota is number {
  return typeof quota === 'number' && Number.isSafeInteger(quota) && quota > 0;
}

function isValidExpiresAtArg(expiresAt: unknown): expiresAt is number {
  return typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > 0;
}

// ─── 消息额度（scope-aware quota）─────────────────────────────────────────────
// quotaKey 的单一格式来源：chat 授权按群+人，global 授权按人。evaluateTalk 拼 key 时
// 复用这两个 builder，保证 store / enforce 两侧格式一致。
export function chatQuotaKey(chatId: string, openId: string): string { return `chat:${chatId}:${openId}`; }
export function globalQuotaKey(openId: string): string { return `global:${openId}`; }

/** 授权时套额度：quota>0 → 重置为 {limit,used:0}（续杯语义）；undefined → 删记录（转无限）。 */
function applyGrantQuota(tx: GrantTx, qk: string, quota: number | undefined): boolean {
  return quota !== undefined && isValidQuotaArg(quota)
    ? tx.quotaSet(qk, { limit: quota, used: 0 })
    : tx.quotaSet(qk, null);
}

/** 授权时套有效期；无有效期代表永久授权（删记录）。 */
function applyGrantExpiry(tx: GrantTx, grantKey: string, expiresAt: number | undefined): boolean {
  return tx.expirySet(
    grantKey,
    expiresAt !== undefined && isValidExpiresAtArg(expiresAt) ? expiresAt : null,
  );
}

export function getGrantExpiresAt(larkAppId: string, grantKey: string): number | undefined {
  if (typeof grantKey !== 'string' || !grantKey || isPrototypeKey(grantKey)) return undefined;
  const map = getBot(larkAppId).config.grantExpiryState;
  if (!map || !Object.prototype.hasOwnProperty.call(map, grantKey)) return undefined;
  const expiresAt = map[grantKey]?.expiresAt;
  // Missing key = permanent. A present but malformed record must NOT collapse
  // to undefined: NaN makes every `expiresAt > now` / `now < expiresAt` check
  // fail closed and keeps isUnmeteredGrantKey from treating it as permanent.
  return typeof expiresAt === 'number' && Number.isFinite(expiresAt) ? expiresAt : Number.NaN;
}

type GlobalRemovalTxResult = { removed: boolean; changed: boolean; wouldOpenBot: boolean };

/**
 * Remove one global grant and its quota/expiry in the current transaction.
 *
 * Every caller must run under mutateBotEntryAndGrantState: `entry` is the latest
 * locked bots.json snapshot for the non-grant anchors, while tx.globalList() is
 * the latest backend snapshot for globalGrants. If this is the final restriction
 * anchor, keep the member AND its exhausted/expired state untouched. Removing
 * only the quota/expiry would accidentally turn a retained grant into unlimited
 * or permanent access; removing the member would open talk + operate to everyone.
 */
function removeGlobalGrantTx(
  larkAppId: string,
  entry: any,
  tx: GrantTx,
  openId: string,
): GlobalRemovalTxResult {
  const currentGlobal = tx.globalList();
  if (currentGlobal.includes(openId)) {
    const remainingGlobal = currentGlobal.filter(id => id !== openId);
    // 锁内/事务提交快照（磁盘 + 授权库）：判定提交后的持久态不会 open。
    const diskCandidate = {
      ...getBot(larkAppId).config,
      allowedUsers: entry.allowedUsers,
      allowedChatGroups: entry.allowedChatGroups,
      ownerOpenId: entry.ownerOpenId,
      p2pOpen: entry.p2pOpen,
      globalGrants: remainingGlobal,
    };
    // 本进程 live 快照：另一写者可能已把锚点（含新的 globalGrants 成员）落盘但尚未
    // 回放进内存。live 的 global 名单必须独立从 live config 删除目标，不能复用事务
    // remainingGlobal——否则 disk-only 的新成员会被误当成 live 锚点（Kimi P2 6496440015）。
    const liveConfig = getBot(larkAppId).config;
    const liveGlobal = Array.isArray(liveConfig.globalGrants) ? liveConfig.globalGrants : [];
    const liveCandidate = { ...liveConfig, globalGrants: liveGlobal.filter(id => id !== openId) };
    if (!botHasConfiguredAllowlist({ config: diskCandidate })
      || !botHasConfiguredAllowlist({ config: liveCandidate })) {
      return { removed: false, changed: false, wouldOpenBot: true };
    }
  }
  const qk = globalQuotaKey(openId);
  const removed = tx.globalRemove(openId);
  const qChanged = tx.quotaSet(qk, null);
  const expiryChanged = tx.expirySet(qk, null);
  return { removed, changed: removed || qChanged || expiryChanged, wouldOpenBot: false };
}

/**
 * 收集所有指向目标 open_id 的 allowedUsers 原始条目（含多个解析到同一 open_id 的邮箱别名
 * 以及直接以 open_id 形式存在于内存或锁定磁盘快照中的条目）。
 */
function rawEntriesForOpenId(
  bot: ReturnType<typeof getBot>,
  openId: string,
  diskAllowedUsers: readonly string[] = bot.config.allowedUsers ?? [],
  resolution: ReadonlyMap<string, string> = bot.rawAllowedUserResolution,
): string[] {
  const matched = new Set<string>();
  const configured = new Set(diskAllowedUsers);
  for (const raw of configured) {
    if (raw === openId || resolution.get(raw) === openId) matched.add(raw);
  }
  return [...matched];
}

/**
 * Resolve every configured alias before a manual revoke. A raw entry without
 * either fresh or last-known-good mapping evidence is not proof that it belongs
 * to somebody else: reporting success would let it regain access on the next
 * healthy resolve. Transient or unclassified failures therefore fail the whole
 * revoke instead of partially deleting grants while leaving such an alias
 * behind. A definitive miss proves the entry currently maps to nobody and must
 * not block revocation of unrelated grants; it is excluded from matching.
 */
async function resolveRawEntriesForRevoke(
  larkAppId: string,
  bot: ReturnType<typeof getBot>,
): Promise<{
  rawEntries: string[];
  map: Map<string, string>;
  unresolved: string[];
  definitiveUnresolved: string[];
  liveGeneration: number;
}> {
  const liveGeneration = bot.allowedUsersResolutionGeneration ?? 0;
  const rawEntries = [...(bot.config.allowedUsers ?? [])];
  const cached = readAllowedUsersResolveCache(config.session.dataDir, larkAppId);
  const previousResolvedMap: Record<string, string> = { ...cached };
  for (const [raw, resolved] of bot.rawAllowedUserResolution) previousResolvedMap[raw] = resolved;

  const known = new Map<string, string>();
  for (const raw of rawEntries) {
    const resolved = bot.rawAllowedUserResolution.get(raw)
      ?? (raw.startsWith('ou_') ? raw : cached[raw]);
    if (resolved) known.set(raw, resolved);
  }
  if (rawEntries.some(raw => !known.has(raw))) {
    let applied: ReturnType<typeof applyAllowedUsersResolve>;
    let entryStatus = new Map<string, EntryResolveStatus>();
    try {
      const resolveResult = await resolveAllowedUsersWithMap(larkAppId, rawEntries);
      entryStatus = resolveResult.entryStatus;
      applied = applyAllowedUsersResolve({ rawEntries, previousResolvedMap, resolveResult });
    } catch {
      // Client construction / an unexpected resolver throw is an outage, not a
      // per-entry verdict. Reuse the canonical transient/cache merge rather
      // than treating the unresolved raw entries as belonging to other users.
      const map = new Map<string, string>();
      for (const raw of rawEntries) {
        if (raw.startsWith('ou_')) {
          map.set(raw, raw);
          entryStatus.set(raw, 'resolved');
        } else {
          entryStatus.set(raw, 'transient');
        }
      }
      applied = applyAllowedUsersResolve({
        rawEntries,
        previousResolvedMap,
        resolveResult: { resolved: [...map.values()], map, errored: true, entryStatus },
      });
    }
    const missing = rawEntries.filter(raw => !raw.startsWith('ou_') && !applied.map.has(raw));
    // A definitive miss proves the entry currently resolves to nobody. It must
    // not permanently block revocation of unrelated grants; only transient or
    // unclassified failures can hide an alias for the target.
    const definitiveUnresolved = missing.filter(raw => entryStatus.get(raw) === 'definitive');
    const unresolved = missing.filter(raw => entryStatus.get(raw) !== 'definitive');
    return { rawEntries, map: applied.map, unresolved, definitiveUnresolved, liveGeneration };
  }
  return {
    rawEntries,
    map: known,
    unresolved: [],
    definitiveUnresolved: [],
    liveGeneration,
  };
}

/** 移除目标后运行时 open_id 集合（R2#3：按 resolved 判，不看 raw 长度）。 */
function resolvedAfterRemoval(larkAppId: string, openId: string): string[] {
  return getBot(larkAppId).resolvedAllowedUsers.filter(u => u !== openId);
}

export async function addChatGrant(
  larkAppId: string, chatId: string, openId: string, quota?: number, expiresAt?: number,
  beforeWrite?: (tx: GrantTx) => void,
): Promise<{ ok: true; created: boolean } | Fail> {
  try { getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }
  if (!isValidGrantIdentifier(chatId) || !isValidGrantIdentifier(openId)) {
    return { ok: false, reason: 'invalid_grant_id' };
  }
  if (quota !== undefined && !isValidQuotaArg(quota)) {
    return { ok: false, reason: 'invalid_quota' };
  }
  if (expiresAt !== undefined && !isValidExpiresAtArg(expiresAt)) {
    return { ok: false, reason: 'invalid_expires_at' };
  }
  const qk = chatQuotaKey(chatId, openId);
  const r = await mutateGrantState<{ created: boolean }>(larkAppId, (tx) => {
    beforeWrite?.(tx);
    const created = tx.chatAdd(chatId, openId);
    // 带额度即（重）设记录；无额度则删除已有记录（转无限）。重新授权 = 续杯/重置。
    const qChanged = applyGrantQuota(tx, qk, quota);
    const expiryChanged = applyGrantExpiry(tx, qk, expiresAt);
    return { write: created || qChanged || expiryChanged, result: { created } };
  });
  if (!r.ok) return r;
  logger.info(`[grant:${larkAppId}] +chat ${chatId} ${openId}${quota ? ` quota=${quota}` : ''}${expiresAt ? ` expiresAt=${expiresAt}` : ''}`);
  return { ok: true, created: r.result.created };
}

/**
 * 全局对话授权：把 open_id 加入 globalGrants（被授权在任意群与本 bot 对话的名单，人/bot 通用）。
 * talk-only —— 只进 canTalk / bot 路由闸，绝不写 allowedUsers、不授 canOperate（与 addChatGrant 同源）。
 */
export async function addGlobalGrant(
  larkAppId: string, openId: string, quota?: number, expiresAt?: number,
): Promise<{ ok: true; created: boolean } | Fail> {
  try { getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }
  if (!isValidGrantIdentifier(openId)) {
    return { ok: false, reason: 'invalid_grant_id' };
  }
  if (quota !== undefined && !isValidQuotaArg(quota)) {
    return { ok: false, reason: 'invalid_quota' };
  }
  if (expiresAt !== undefined && !isValidExpiresAtArg(expiresAt)) {
    return { ok: false, reason: 'invalid_expires_at' };
  }
  const qk = globalQuotaKey(openId);
  const r = await mutateGrantState<{ created: boolean }>(larkAppId, (tx) => {
    const created = tx.globalAdd(openId);
    const qChanged = applyGrantQuota(tx, qk, quota);
    const expiryChanged = applyGrantExpiry(tx, qk, expiresAt);
    return { write: created || qChanged || expiryChanged, result: { created } };
  });
  if (!r.ok) return r;
  logger.info(`[grant:${larkAppId}] +global ${openId}${quota ? ` quota=${quota}` : ''}${expiresAt ? ` expiresAt=${expiresAt}` : ''}`);
  return { ok: true, created: r.result.created };
}

/**
 * scope-aware talk-only 移除：删本群 chatGrants[chatId] 中的 openId + 其 chat quota 记录。
 * 额度用尽/崩溃自愈时调。不碰 allowedUsers、不碰 globalGrants，故无 would_open_bot 守卫。
 */
export async function removeChatGrant(
  larkAppId: string, chatId: string, openId: string,
): Promise<{ ok: true; removed: boolean } | Fail> {
  try { getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }
  if (!isValidGrantIdentifier(chatId) || !isValidGrantIdentifier(openId)) {
    return { ok: false, reason: 'invalid_grant_id' };
  }
  const qk = chatQuotaKey(chatId, openId);
  const r = await mutateGrantState<{ removed: boolean }>(larkAppId, (tx) => {
    const removed = tx.chatRemove(chatId, openId);
    const qChanged = tx.quotaSet(qk, null);
    const expiryChanged = tx.expirySet(qk, null);
    return { write: removed || qChanged || expiryChanged, result: { removed } };
  });
  if (!r.ok) return r;
  logger.info(`[grant:${larkAppId}] -chat ${chatId} ${openId} (quota exhausted/heal)`);
  return { ok: true, removed: r.result.removed };
}

/**
 * scope-aware talk-only 移除：删 globalGrants 中的 openId + 其 global quota 记录。
 * talk-only，不碰 allowedUsers。
 *
 * P1 权限放大守卫：当 globalGrants 是 bot 唯一的限制态锚点（allowedUsers /
 * allowedChatGroups / ownerOpenId / p2pOpen 均空）时，删空会让 botHasConfiguredAllowlist()
 * 变 false，evaluateTalk 与 canOperate 都回退到「空名单=open」，等于全员可对话/操作。
 * 故在同一把 RMW/事务锁内按撤销后的候选配置判定，会翻成 open 就不写并返回
 * would_open_bot（与 revokeGrant 的 allowedUsers 守卫同义）；批量/并发由锁内判定覆盖。
 */
export async function removeGlobalGrant(
  larkAppId: string, openId: string,
): Promise<{ ok: true; removed: boolean } | Fail> {
  try { getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }
  if (!isValidGrantIdentifier(openId)) {
    return { ok: false, reason: 'invalid_grant_id' };
  }
  const r = await mutateBotEntryAndGrantState<{ removed: boolean } | { guard: 'would_open_bot' }>(larkAppId, (entry, tx) => {
    const removal = removeGlobalGrantTx(larkAppId, entry, tx, openId);
    if (removal.wouldOpenBot) {
      return { entryChanged: false, grantsChanged: false, result: { guard: 'would_open_bot' as const } };
    }
    return { entryChanged: false, grantsChanged: removal.changed, result: { removed: removal.removed } };
  });
  if (!r.ok) return r;
  if ('guard' in r.result) return { ok: false, reason: r.result.guard };
  logger.info(`[grant:${larkAppId}] -global ${openId} (quota exhausted/heal)`);
  return { ok: true, removed: r.result.removed };
}

/**
 * 仅当持久层中的过期时间仍等于观察值且确已到期时回收，避免异步清理误删刚续期的授权。
 */
export async function removeExpiredGrant(
  larkAppId: string,
  scope: 'chat' | 'global',
  chatId: string | undefined,
  openId: string,
  observedExpiresAt: number,
  now: number = Date.now(),
): Promise<{ ok: true; removed: boolean } | Fail> {
  try { getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }
  if ((scope !== 'chat' && scope !== 'global')
    || !isValidGrantIdentifier(openId)
    || (scope === 'chat' && !isValidGrantIdentifier(chatId))) {
    return { ok: false, reason: 'invalid_grant_id' };
  }
  if (!isValidExpiresAtArg(observedExpiresAt) || typeof now !== 'number' || !Number.isFinite(now)) {
    return { ok: false, reason: 'invalid_expiry_args' };
  }
  const grantKey = scope === 'chat' ? chatQuotaKey(chatId!, openId) : globalQuotaKey(openId);
  const r = await mutateBotEntryAndGrantState<{ removed: boolean } | { guard: 'would_open_bot' }>(larkAppId, (entry, tx) => {
    const current = tx.expiryGet(grantKey);
    if (current === undefined || current !== observedExpiresAt || !(current <= now)) {
      return { entryChanged: false, grantsChanged: false, result: { removed: false } };
    }
    if (scope === 'global') {
      const removal = removeGlobalGrantTx(larkAppId, entry, tx, openId);
      if (removal.wouldOpenBot) {
        return { entryChanged: false, grantsChanged: false, result: { guard: 'would_open_bot' as const } };
      }
      return { entryChanged: false, grantsChanged: removal.changed, result: { removed: removal.removed } };
    }
    const removed = tx.chatRemove(chatId!, openId);
    const qChanged = tx.quotaSet(grantKey, null);
    const expiryChanged = tx.expirySet(grantKey, null);
    return { entryChanged: false, grantsChanged: removed || qChanged || expiryChanged, result: { removed } };
  });
  if (!r.ok) return r;
  if ('guard' in r.result) return { ok: false, reason: r.result.guard };
  if (r.result.removed) logger.info(`[grant:${larkAppId}] expired ${grantKey}`);
  return { ok: true, removed: r.result.removed };
}

/**
 * 回收本 bot 所有已到期的授权（成员 + 额度 + 有效期记录）。授权**只在过期时**自动回收：
 * 平时由 grantNotExpired 在对方下一条消息时顺手清，对方此后不再说话的过期授权会一直留着，
 * 由 daemon 启动时和定期调用本函数清掉。逐条走 removeExpiredGrant 的条件式清理，
 * 不会误删刚续期的授权。返回实际撤掉的授权数（只剩有效期记录、成员早已不在的也会清掉，但不计入）。
 */
export async function sweepExpiredGrants(larkAppId: string, now: number = Date.now()): Promise<number> {
  if (typeof now !== 'number' || !Number.isFinite(now)) return 0;
  let expiry: { [grantKey: string]: { expiresAt: number } } | undefined;
  try { expiry = getBot(larkAppId).config.grantExpiryState; } catch { return 0; }
  let revoked = 0;
  for (const [grantKey, rec] of Object.entries(expiry ?? {})) {
    const expiresAt = rec?.expiresAt;
    if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || !(expiresAt <= now)) continue;
    const parsed = parseGrantKey(grantKey);
    if (!parsed) continue;
    const r = await removeExpiredGrant(
      larkAppId,
      parsed.scope,
      parsed.scope === 'chat' ? parsed.chatId : undefined,
      parsed.openId,
      expiresAt,
      now,
    );
    if (r.ok && r.removed) revoked++;
  }
  return revoked;
}

/**
 * 扣一次额度（一条对话输入）。RMW 锁内递增、内存以锁内磁盘快照 used 为准。
 * 无记录 → tracked:false（无需 enforce，放行）。
 * 已达/超上限 → allow:false（应拦本条 + 自愈 revoke）。
 * 正常递增 → allow:true，exhausted=（used 恰好达 limit），调用方放行本条、若 exhausted 则处理后 revoke。
 * 基础设施失败（getBot / RMW）会 throw —— 调用方 catch 后 fail-closed（拒发以保硬上限）。
 *
 * defaultLimit>0 且 quotaKey 对应记录不存在时：懒初始化 {limit:defaultLimit, used:1}。
 * **当前生产路径下没有调用方会传入 defaultLimit**：它原是 oncall 腿的兜底，而 oncall 现在恒不挂
 * quotaKey（见 event-dispatcher.oncallTalk）；访客额度记录是发卡那一刻按 `defaultLimit ?? 3` 写好的。
 * 参数保留是为了不改签名（留作独立 cleanup），懒初始化分支因此也不再有生产调用方。
 *
 * `expiredGrant`（可选）：**同样已无生产产出方**。原是「oncall ∩ chatGrant 交集」用——传入时锁内以
 *   「本 key 的当前 expiry」为唯一权威判定，过期则原子清「成员+quota+expiry」并回落 default。
 *   oncall 不再挂 quotaKey 后这个描述符不再被产生（纯 chatGrant / globalGrant 的过期一直走
 *   grantNotExpired 拒发 + 条件式清理，与本参数无关）。逻辑保留、行为未改。
 */
export async function consumeQuota(
  larkAppId: string,
  quotaKey: string,
  defaultLimit?: number,
  expiredGrant?: { scope: 'chat' | 'global'; chatId?: string; openId: string; now?: number },
): Promise<{ tracked: boolean; allow: boolean; exhausted: boolean; used: number; limit: number }> {
  const bot = getBot(larkAppId); // throw → 调用方 fail-closed
  if (typeof quotaKey !== 'string' || !quotaKey || isPrototypeKey(quotaKey)) {
    throw new Error('consumeQuota invalid quotaKey');
  }
  if (expiredGrant !== undefined) {
    if (expiredGrant.now !== undefined && (typeof expiredGrant.now !== 'number' || !Number.isFinite(expiredGrant.now))) {
      throw new Error('consumeQuota invalid expiredGrant.now');
    }
    if (expiredGrant.scope !== 'chat' && expiredGrant.scope !== 'global') {
      throw new Error('consumeQuota invalid expiredGrant.scope');
    }
    if (!isValidGrantIdentifier(expiredGrant.openId)) {
      throw new Error('consumeQuota invalid expiredGrant.openId');
    }
    if (expiredGrant.scope === 'chat' && !isValidGrantIdentifier(expiredGrant.chatId)) {
      throw new Error('consumeQuota missing or invalid expiredGrant.chatId');
    }
  }
  if (defaultLimit !== undefined && !isValidQuotaArg(defaultLimit)) {
    throw new Error('consumeQuota invalid defaultLimit');
  }
  type Res = { tracked: boolean; allow: boolean; exhausted: boolean; used: number; limit: number };
  const initLimitRaw = defaultLimit ?? 0;
  const now = expiredGrant?.now ?? Date.now();
  if (!Number.isFinite(now)) {
    throw new Error('consumeQuota invalid clock');
  }
  const r = await mutateBotEntryAndGrantState<Res>(larkAppId, (entry, tx) => {
    // grantCleared: 事务内是否真的清掉了整条 grant（CAS 命中）；清掉了就必须落盘。
    let grantCleared = false;
    // 交集原子清理（收口在同一个事务，基于**事务内快照**而非陈旧 evaluate 观察值决策）：
    //   本 key 的**当前** expiry 存在且 <= now → grant 确已过期 → 原子清「成员+quota+expiry」，
    //   本条按「无记录」走 oncall default。否则（无 expiry=永久 / expiry 在未来=已续期）→ grant
    //   仍 live → 不兜 default，按现有记录消费（无记录=显式不限→保持不限）。以当前 expiry 为准，
    //   天然覆盖各交错时序：
    //     • 同一 expiry 仍过期 → 清；• 续期为未来/永久 → 不清、live；• 换成另一个但也已过期 → 照清
    //       （不遗留陈旧已耗尽 rec 误拒本条，也无需等下一条自愈）；• 已被别处整条清（无 expiry
    //       且非成员）→ 走「无 expiry」分支不清，按普通 oncall 回落 default。
    let initLimit = initLimitRaw;
    if (expiredGrant) {
      const cur = tx.expiryGet(quotaKey);
      if (cur !== undefined && Number.isFinite(cur) && cur <= now) {
        // 当前 expiry 确已过期 → 原子清整条 grant，回落 default
        if (expiredGrant.scope === 'chat') {
          tx.chatRemove(expiredGrant.chatId!, expiredGrant.openId);
          tx.quotaSet(quotaKey, null);
          tx.expirySet(quotaKey, null);
          grantCleared = true;
        } else {
          const removal = removeGlobalGrantTx(larkAppId, entry, tx, expiredGrant.openId);
          if (removal.wouldOpenBot) {
            // 到期记录必须留下来维持限制态；本条不得转入 oncall/default 放行。
            const rec = tx.quotaGet(quotaKey);
            return {
              entryChanged: false,
              grantsChanged: false,
              result: { tracked: true, allow: false, exhausted: true, used: rec?.used ?? 0, limit: rec?.limit ?? 0 },
            };
          }
          grantCleared = removal.changed;
        }
      } else {
        // 当前无 expiry（永久 / 已被整条清）或 expiry 在未来（已续期）→ grant 仍 live 或该用户已
        // 非成员：靠**当前是否仍是成员**决定是否抑制 default。
        //   • 仍是成员 → live grant（续期/改永久/永久不限）→ 不兜 default，按现有记录/不限消费；
        //   • 已非成员（被 revoke / 已被别处整条清）→ 普通 oncall 访客 → 回落 default（保留 initLimit）。
        const isMember = expiredGrant.scope === 'chat'
          ? tx.chatHas(expiredGrant.chatId!, expiredGrant.openId)
          : tx.globalHas(expiredGrant.openId);
        if (isMember) initLimit = 0; // 仍是成员且未过期 → live → 抑制 default
      }
    }
    const rec = tx.quotaGet(quotaKey);
    if (!rec) {
      if (!initLimit) return { entryChanged: false, grantsChanged: grantCleared, result: { tracked: false, allow: true, exhausted: false, used: 0, limit: 0 } };
      // 懒初始化：defaultLimit 生效，首次命中即 used=1
      tx.quotaSet(quotaKey, { limit: initLimit, used: 1 });
      return { entryChanged: false, grantsChanged: true, result: { tracked: true, allow: true, exhausted: 1 >= initLimit, used: 1, limit: initLimit } };
    }
    if (rec.used >= rec.limit) {
      return { entryChanged: false, grantsChanged: false, result: { tracked: true, allow: false, exhausted: true, used: rec.used, limit: rec.limit } };
    }
    const used = rec.used + 1;
    tx.quotaSet(quotaKey, { ...rec, used });
    return { entryChanged: false, grantsChanged: true, result: { tracked: true, allow: true, exhausted: used >= rec.limit, used, limit: rec.limit } };
  });
  if (!r.ok) throw new Error(`consumeQuota RMW failed: ${r.reason}`);
  // 已提交的成员/额度改动已按操作回放进内存；未写盘的「已超额」也把内存额度对齐到持久层快照。
  // limit=0 是最后 global 锚点到期的 fail-closed 拒绝标记，不能写成非法 quota 记录。
  if (r.result.tracked && r.result.limit > 0) {
    const tx = objectGrantTx(bot.config);
    const current = tx.quotaGet(quotaKey);
    tx.quotaSet(quotaKey, {
      limit: r.result.limit, used: r.result.used,
      ...(current?.reservationIds ? { reservationIds: current.reservationIds } : {}),
    });
  }
  return r.result;
}

type ScopedGrantChargeTarget =
  | { scope: 'chat'; chatId: string; openId: string }
  | { scope: 'global'; openId: string };

/**
 * 事务内共享扣费判定：同步校验成员存在性、未过期（`expiresAt > nowMs`，与 `<= now` 到期边界一致）
 * 与额度余量；已过期或超额时拒发且不修改成员/额度/有效期状态（保留末锚点），扣尽时按 scope 回收。
 */
function chargeGrantQuotaInTx(
  larkAppId: string,
  entry: any,
  tx: GrantTx,
  quotaKey: string,
  target: ScopedGrantChargeTarget | undefined,
  nowMs: number,
): { allow: boolean; used: number } {
  const memberMatches = target !== undefined && (
    target.scope === 'chat'
      ? tx.chatHas(target.chatId, target.openId)
      : tx.globalHas(target.openId)
  );
  const expiresAt = tx.expiryGet(quotaKey);
  const notExpired = expiresAt === undefined || (Number.isFinite(expiresAt) && expiresAt > nowMs);
  const rec = tx.quotaGet(quotaKey);
  const allow = memberMatches && notExpired && (!rec || rec.used < rec.limit);
  let used = rec?.used ?? 0;
  if (allow && rec) {
    const quota = { ...rec, used: rec.used + 1 };
    tx.quotaSet(quotaKey, quota);
    used = quota.used;
    if (quota.used >= quota.limit) {
      if (target.scope === 'chat') {
        tx.chatRemove(target.chatId, target.openId);
        tx.quotaSet(quotaKey, null);
        tx.expirySet(quotaKey, null);
      } else {
        // If this is the last anchor, retain the now-exhausted quota record.
        removeGlobalGrantTx(larkAppId, entry, tx, target.openId);
      }
    }
  }
  return { allow, used };
}

/**
 * Atomically charge one dispatch launch at most once. The durable receipt and
 * quota increment share one grant-state transaction, closing the crash window
 * between an irreversible charge and admission-store commit.
 */
export async function consumeDispatchLaunchQuotaOnce(
  input: { larkAppId: string; quotaKey: string; receiptId: string; sourceOpenId: string; grantChatId?: string },
): Promise<{ allow: boolean }> {
  const { larkAppId, quotaKey, receiptId, sourceOpenId, grantChatId } = input;
  getBot(larkAppId); // throw → 调用方 fail-closed
  if (typeof receiptId !== 'string' || !receiptId || isPrototypeKey(receiptId)) {
    throw new Error('dispatch launch quota invalid receiptId');
  }
  if (typeof quotaKey !== 'string' || !quotaKey || isPrototypeKey(quotaKey)) {
    throw new Error('dispatch launch quota invalid quotaKey');
  }
  const r = await mutateBotEntryAndGrantState<{ allow: boolean }>(larkAppId, (entry, tx) => {
    const existing = tx.receiptGet(receiptId);
    if (existing && typeof existing.allow === 'boolean') {
      return { entryChanged: false, grantsChanged: false, result: { allow: existing.allow } };
    }
    // Expiry must be checked against the transaction attempt, not the time before
    // a potentially contended bots.json / SQLite lock wait.
    const nowMs = Date.now();
    const chargedAt = new Date(nowMs).toISOString();
    const target: ScopedGrantChargeTarget | undefined = grantChatId !== undefined
      ? (quotaKey === chatQuotaKey(grantChatId, sourceOpenId)
        ? { scope: 'chat', chatId: grantChatId, openId: sourceOpenId }
        : undefined)
      : (quotaKey === globalQuotaKey(sourceOpenId)
        ? { scope: 'global', openId: sourceOpenId }
        : undefined);
    const { allow } = chargeGrantQuotaInTx(larkAppId, entry, tx, quotaKey, target, nowMs);
    tx.receiptSet(receiptId, { allow, chargedAt });
    return { entryChanged: false, grantsChanged: true, result: { allow } };
  });
  if (!r.ok) throw new Error(`dispatch launch quota RMW failed: ${r.reason}`);
  return { allow: r.result.allow };
}

async function consumeCollabScopedQuotaOnce(
  input: { larkAppId: string; receiptId: string; quotaKey?: string; sourceOpenId: string; reason: string },
  errorPrefix: string,
): Promise<{ allow: boolean; used: number; quotaKey?: string; chargedAt: string; reason?: string }> {
  const { larkAppId, receiptId, quotaKey, sourceOpenId, reason } = input;
  getBot(larkAppId); // throw → 调用方 fail-closed
  if (typeof receiptId !== 'string' || !receiptId || isPrototypeKey(receiptId)) {
    throw new Error(`${errorPrefix} invalid receiptId`);
  }
  if (quotaKey !== undefined && (typeof quotaKey !== 'string' || !quotaKey || isPrototypeKey(quotaKey))) {
    throw new Error(`${errorPrefix} invalid quotaKey`);
  }
  const r = await mutateBotEntryAndGrantState<{ allow: boolean; used: number; chargedAt: string; reason?: string; quotaKey?: string }>(larkAppId, (entry, tx) => {
    const existing = tx.receiptGet(receiptId);
    if (existing && typeof existing.allow === 'boolean') {
      // G2：命中早退回放完整持久回执（含 chargedAt/reason/quotaKey），不拼接当前输入。
      return {
        entryChanged: false,
        grantsChanged: false,
        result: { allow: existing.allow, used: existing.used ?? 0, chargedAt: existing.chargedAt, reason: existing.reason, quotaKey: existing.quotaKey },
      };
    }
    const nowMs = Date.now();
    const chargedAt = new Date(nowMs).toISOString();
    // 免额度：只有缺省 quotaKey 才直接放行；空串在入口已拒绝。
    if (quotaKey === undefined) {
      tx.receiptSet(receiptId, { allow: true, chargedAt, used: 0, reason, quotaKey: undefined });
      return { entryChanged: false, grantsChanged: true, result: { allow: true, used: 0, chargedAt, reason, quotaKey: undefined } };
    }
    // G1：来源 scope 由 quotaKey 决定，不靠 grantChatId 是否存在。
    const parsed = parseGrantKey(quotaKey);
    const target: ScopedGrantChargeTarget | undefined = parsed && parsed.openId === sourceOpenId ? parsed : undefined;
    const { allow, used } = chargeGrantQuotaInTx(larkAppId, entry, tx, quotaKey, target, nowMs);
    tx.receiptSet(receiptId, { allow, chargedAt, used, reason, quotaKey });
    return { entryChanged: false, grantsChanged: true, result: { allow, used, chargedAt, reason, quotaKey } };
  });
  if (!r.ok) throw new Error(`${errorPrefix} RMW failed: ${r.reason}`);
  return { allow: r.result.allow, used: r.result.used, chargedAt: r.result.chargedAt, reason: r.result.reason, quotaKey: r.result.quotaKey };
}

/**
 * 协作 creator 准入扣费（PR-2a F1/F2/R3/G1/G2）：扣费与准入回执同事务原子落盘。
 *
 * 幂等键 = `creatorAdmissionOperationId`（`adm_<64hex>`），quotaKey 用当次 ev.quotaKey。
 * 免额度授权（owner/allowedUser，无 quotaKey）只写回执、不动额度（used=0）。回执携带
 * 当次 reason/quotaKey/used/chargedAt 事实快照，供恢复路径重建 provenance。
 *
 * G1：来源 scope 由 quotaKey 决定（`chat:…` = chatGrant，`global:…` = globalGrant），
 * 不靠「grantChatId 是否存在」判断——否则 DM 恒传 chatId 会让合法 globalGrant 永远不匹配。
 * G2：命中/新写两条路径都从持久回执回放完整事实（allow/used/reason/quotaKey/chargedAt），
 * 禁止用当前输入的 quotaKey / 当前时间拼接，同 key 重投事实恒等。
 *
 * 保留 creator 身份边界：quotaKey 只用当次 evaluateTalk 产出的 key，不用调用方拼的 key。
 */
export async function consumeCollabAdmissionOnce(
  input: { larkAppId: string; receiptId: string; quotaKey?: string; sourceOpenId: string; reason: string },
): Promise<{ allow: boolean; used: number; quotaKey?: string; chargedAt: string; reason?: string }> {
  return consumeCollabScopedQuotaOnce(input, 'collab admission quota');
}

/**
 * 协作 kickoff 目标扣费（PR-3a）：扣费与回执同事务原子落盘。
 *
 * 幂等键 = kickoffId（`kick_<64hex>`）。talk/quotaKey 由**目标 daemon 自己** evaluateBotTalk
 * 产出后传入（不接收 creator 传的 app-scoped open_id 当事实）。重复 prepare/query 返回同一
 * receipt 不二扣；取消按 commit/release 语义由调用方结算。回执带 used/reason/quotaKey/chargedAt。
 */
export async function consumeCollabKickoffOnce(
  input: { larkAppId: string; receiptId: string; quotaKey?: string; sourceOpenId: string; reason: string },
): Promise<{ allow: boolean; used: number; quotaKey?: string; chargedAt: string; reason?: string }> {
  return consumeCollabScopedQuotaOnce(input, 'collab kickoff quota');
}

/**
 * 读取协作 creator 准入回执（durable）。用于恢复路径：投影写失败时从 grant-state
 * 重建 provenance，不二扣也不丢已扣额度。
 */
export function getCollabAdmissionReceipt(larkAppId: string, receiptId: string): { allow: boolean; used: number; reason?: string; quotaKey?: string; chargedAt: string } | undefined {
  if (typeof receiptId !== 'string' || !receiptId || isPrototypeKey(receiptId)) return undefined;
  try {
    const map = getBot(larkAppId).config.dispatchLaunchQuotaReceipts;
    if (!map || !Object.prototype.hasOwnProperty.call(map, receiptId)) return undefined;
    const rec = map[receiptId];
    if (!rec || typeof rec.allow !== 'boolean' || typeof rec.chargedAt !== 'string') return undefined;
    return { allow: rec.allow, used: rec.used ?? 0, reason: rec.reason, quotaKey: rec.quotaKey, chargedAt: rec.chargedAt };
  } catch {
    return undefined;
  }
}

/**
 * 整群 talk 授权：把 chatId 加入 allowedChatGroups（"talk-open 的 chat_id 列表"）。
 * 命中后该 chat 任何成员都过 canTalk（见 event-dispatcher.canTalk），不授 canOperate。
 */
export async function addAllowedChatGroup(
  larkAppId: string, chatId: string,
): Promise<{ ok: true; created: boolean } | Fail> {
  let bot; try { bot = getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }
  if (!isValidGrantIdentifier(chatId)) {
    return { ok: false, reason: 'invalid_grant_id' };
  }
  const r = await rmwBotEntry<{ created: boolean }>(larkAppId, (entry) => {
    const cur: string[] = Array.isArray(entry.allowedChatGroups) ? entry.allowedChatGroups : [];
    const created = !cur.includes(chatId);
    if (created) cur.push(chatId);
    entry.allowedChatGroups = cur;
    return { write: created, result: { created } };
  });
  if (!r.ok) return r;
  if (r.result.created) {
    bot.config.allowedChatGroups = [...(bot.config.allowedChatGroups ?? []), chatId];
    logger.info(`[grant:${larkAppId}] +chatGroup ${chatId}`);
  }
  return { ok: true, created: r.result.created };
}

/**
 * 撤销整群 talk 授权：把 chatId 从 allowedChatGroups 移除。
 *
 * 与 removeGlobalGrant 同源的末锚点防开放守卫：在 mutateBotEntryAndGrantState 事务锁内
 * 同时读取锁定 bots.json 条目与授权库权威 globalGrants，分别校验 diskCandidate 与
 * liveCandidate 的 botHasConfiguredAllowlist()；若移除会让持久态或本进程内存翻成全开放，
 * 拒绝落盘并返回 would_open_bot。
 */
export async function removeAllowedChatGroup(
  larkAppId: string, chatId: string,
): Promise<{ ok: true; removed: boolean } | Fail> {
  let bot; try { bot = getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }
  if (!isValidGrantIdentifier(chatId)) {
    return { ok: false, reason: 'invalid_grant_id' };
  }
  const r = await mutateBotEntryAndGrantState<{ removed: boolean } | { guard: 'would_open_bot' }>(larkAppId, (entry, tx) => {
    const cur: string[] = Array.isArray(entry.allowedChatGroups) ? entry.allowedChatGroups : [];
    const removed = cur.includes(chatId);
    if (!removed) {
      return { entryChanged: false, grantsChanged: false, result: { removed: false } };
    }
    const next = cur.filter((c: string) => c !== chatId);
    const liveConfig = getBot(larkAppId).config;
    const diskCandidate = {
      ...liveConfig,
      allowedUsers: entry.allowedUsers,
      allowedChatGroups: next,
      ownerOpenId: entry.ownerOpenId,
      p2pOpen: entry.p2pOpen,
      globalGrants: tx.globalList(),
    };
    const liveGroups = Array.isArray(liveConfig.allowedChatGroups) ? liveConfig.allowedChatGroups : [];
    const liveCandidate = {
      ...liveConfig,
      allowedChatGroups: liveGroups.filter((c: string) => c !== chatId),
    };
    if (!botHasConfiguredAllowlist({ config: diskCandidate })
      || !botHasConfiguredAllowlist({ config: liveCandidate })) {
      return { entryChanged: false, grantsChanged: false, result: { guard: 'would_open_bot' as const } };
    }
    if (next.length > 0) entry.allowedChatGroups = next;
    else delete entry.allowedChatGroups;
    return { entryChanged: true, grantsChanged: false, result: { removed: true } };
  });
  if (!r.ok) return r;
  if ('guard' in r.result) return { ok: false, reason: r.result.guard };
  if (r.result.removed) {
    const next = (bot.config.allowedChatGroups ?? []).filter(c => c !== chatId);
    if (next.length > 0) bot.config.allowedChatGroups = next;
    else delete bot.config.allowedChatGroups;
    logger.info(`[grant:${larkAppId}] -chatGroup ${chatId}`);
  }
  return { ok: true, removed: r.result.removed };
}

/**
 * 彻底撤销：同一次读改写内删 chatGrants[chatId]、全局 allowedUsers（全部别名与裸 open_id）与
 * bots.json 后端下三支同一次落盘；SQLite 后端下授权事务嵌在 bots.json 锁内先提交（见 mutateBotEntryAndGrantState）。
 * allowedUsers 与 globalGrants 都有锁内防开放守卫：任一者是最后一个限制态锚点时都不能删到 open。
 *   #2  禁止撤销当前 owner 本人（含锁内磁盘 ownerOpenId 复核，防并发漂移）。
 *   R2#3 移除后运行时 resolvedAllowedUsers 不能变空（catch 未解析 email 导致 resolved 空）。
 *   R3#3 在 RMW 锁内按最新磁盘 entry 再判一次（catch 并发写把 allowlist 删空）。
 */
export async function revokeGrant(
  larkAppId: string, chatId: string, openId: string,
): Promise<{ ok: true; removed: { chat: boolean; global: boolean; globalTalk: boolean } } | Fail> {
  let bot; try { bot = getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }
  if (!isValidGrantIdentifier(chatId) || !isValidGrantIdentifier(openId)) {
    return { ok: false, reason: 'invalid_grant_id' };
  }

  // #2：owner 本人不可撤。
  if (openId === getOwnerOpenId(larkAppId)) return { ok: false, reason: 'would_open_bot' };

  const revokeResolution = await resolveRawEntriesForRevoke(larkAppId, bot);
  if (revokeResolution.unresolved.length > 0) return { ok: false, reason: 'identity_unresolved' };
  if (revokeResolution.definitiveUnresolved.length > 0) {
    logger.warn(
      `[grant:${larkAppId}] revoke proceeds with ${revokeResolution.definitiveUnresolved.length} `
      + 'definitively unresolved allowedUsers entry(ies) excluded from alias matching',
    );
  }

  const initialRawEntries = rawEntriesForOpenId(
    bot, openId, revokeResolution.rawEntries, revokeResolution.map,
  );
  // R2#3：进程内 resolved 视角的早判（含未解析 email 兜底），失败给即时反馈。
  if (initialRawEntries.length > 0 && resolvedAfterRemoval(larkAppId, openId).length === 0) {
    return { ok: false, reason: 'would_open_bot' };
  }

  type Res = { chat: boolean; global: boolean; globalTalk: boolean; removedRawEntries: string[] };
  const r = await mutateBotEntryAndGrantState<Res | { guard: 'would_open_bot' | 'identity_unresolved' }>(larkAppId, (entry, tx) => {
    const lockedBot = getBot(larkAppId);
    // A newer set/retry may have published another mapping while our resolver was
    // in flight. Generations are monotonic (including A→B→A content changes), and
    // a replaced registry object is never the same evidence generation.
    if (lockedBot !== bot
      || (lockedBot.allowedUsersResolutionGeneration ?? 0) !== revokeResolution.liveGeneration) {
      return { entryChanged: false, grantsChanged: false, result: { guard: 'identity_unresolved' as const } };
    }
    const rawList: string[] = Array.isArray(entry.allowedUsers) ? entry.allowedUsers : [];
    // Fresh pre-lock evidence is valid only while the live generation stays
    // unchanged. Concurrent mappings can fill newly-added raw entries.
    const preflightRaws = new Set(revokeResolution.rawEntries);
    const definitiveUnresolved = new Set(revokeResolution.definitiveUnresolved);
    const resolution = new Map(revokeResolution.map);
    for (const raw of rawList) {
      if (raw.startsWith('ou_')) resolution.set(raw, raw);
      else if (!preflightRaws.has(raw)) {
        const live = lockedBot.rawAllowedUserResolution.get(raw);
        if (live) resolution.set(raw, live);
      }
    }
    // 锁内复核最新磁盘 ownerOpenId / 已解析 ownerUnionId，防止并发刚将目标设为 owner 时仍被撤销。
    const ownerByUnion = typeof entry.ownerUnionId === 'string'
      ? resolution.get(entry.ownerUnionId) ?? lockedBot.rawAllowedUserResolution.get(entry.ownerUnionId)
      : undefined;
    if ((typeof entry.ownerOpenId === 'string' && entry.ownerOpenId === openId) || ownerByUnion === openId) {
      return { entryChanged: false, grantsChanged: false, result: { guard: 'would_open_bot' as const } };
    }
    if (rawList.some(raw => !raw.startsWith('ou_')
      && !resolution.has(raw)
      && !definitiveUnresolved.has(raw))) {
      return { entryChanged: false, grantsChanged: false, result: { guard: 'identity_unresolved' as const } };
    }
    const candidateRaws = rawEntriesForOpenId(lockedBot, openId, rawList, resolution);
    const candidateSet = new Set(candidateRaws);
    const removedRawEntries = rawList.filter((u: string) => candidateSet.has(u));
    const willRemoveGlobal = removedRawEntries.length > 0;
    const remainingRaw = willRemoveGlobal ? rawList.filter((u: string) => !candidateSet.has(u)) : rawList;
    // R3#3：在锁内、对最新磁盘快照判定——移除全局会清空 allowlist 则拒绝（防并发删空）。
    if (willRemoveGlobal && remainingRaw.length === 0) {
      return { entryChanged: false, grantsChanged: false, result: { guard: 'would_open_bot' as const } };
    }
    if (willRemoveGlobal && lockedBot.resolvedAllowedUsers.includes(openId) && resolvedAfterRemoval(larkAppId, openId).length === 0) {
      return { entryChanged: false, grantsChanged: false, result: { guard: 'would_open_bot' as const } };
    }
    // 若同时要移除 allowedUsers，则传入扣除后的磁盘快照给 globalGrants 末锚点守卫。
    const nextEntry = willRemoveGlobal ? { ...entry, allowedUsers: remainingRaw } : entry;
    const globalRemoval = removeGlobalGrantTx(larkAppId, nextEntry, tx, openId);
    if (globalRemoval.wouldOpenBot) {
      return { entryChanged: false, grantsChanged: false, result: { guard: 'would_open_bot' as const } };
    }
    const chat = tx.chatRemove(chatId, openId);
    let global = false;
    if (willRemoveGlobal) {
      entry.allowedUsers = remainingRaw;
      global = true;
    }
    const globalTalk = globalRemoval.removed;
    // 手动 /revoke 一并清本群额度与有效期；global 两支已由共享守卫清理或保留。
    const qChat = tx.quotaSet(chatQuotaKey(chatId, openId), null);
    const eChat = tx.expirySet(chatQuotaKey(chatId, openId), null);
    return {
      entryChanged: global,
      grantsChanged: chat || globalRemoval.changed || qChat || eChat,
      result: { chat, global, globalTalk, removedRawEntries },
    };
  });
  if (!r.ok) return r;
  if ('guard' in r.result) return { ok: false, reason: r.result.guard };

  // 授权侧的内存缓存已按提交的操作回放；这里只同步 allowedUsers 这一支。
  // The registry entry may have been replaced while contact resolution was in
  // flight; apply the committed removal to the currently registered live bot.
  let committedBot = bot;
  try { committedBot = getBot(larkAppId); } catch { /* bot torn down after commit */ }
  const removedUnique = [...new Set(r.result.removedRawEntries)];
  const definitiveUnresolved = [...new Set(revokeResolution.definitiveUnresolved)];
  const resolutionEntriesToDelete = [...new Set([...removedUnique, ...definitiveUnresolved])];
  if (r.result.global || definitiveUnresolved.length > 0) {
    const nextResolution = new Map(committedBot.rawAllowedUserResolution);
    if (r.result.global) {
      const removedSet = new Set(removedUnique);
      committedBot.config.allowedUsers = (committedBot.config.allowedUsers ?? []).filter(u => !removedSet.has(u));
    }
    for (const raw of resolutionEntriesToDelete) nextResolution.delete(raw);
    for (const [raw, resolved] of nextResolution) {
      if (resolved === openId) nextResolution.delete(raw);
    }
    publishAllowedUsersResolution(
      committedBot,
      committedBot.resolvedAllowedUsers.filter(u => u !== openId),
      nextResolution,
    );
    // Keep the last-known-good sidecar + dashboard descriptor in lockstep with
    // the revoke. Drop every revoked raw key and any definitively-invalid stale
    // mapping from the cache (retainKeys = the current config) so a later
    // transient resolve cannot revive the just-revoked user from stale cache.
    // republish so create-group's creator picker doesn't keep offering it.
    // retainKeys 必须并上 blockedUsers：sidecar 与黑名单共用，/revoke 写回不得
    // 把黑名单的 raw→ou_ 缓存剪掉（否则 contact API 降级期重启会让 email/on_
    // 形式的黑名单条目解析为空而漏拦，P1c）。
    if (resolutionEntriesToDelete.length > 0) {
      writeAllowedUsersResolveCache(config.session.dataDir, larkAppId, {
        map: {},
        deleteEntries: resolutionEntriesToDelete,
        retainKeys: [...new Set([...(committedBot.config.allowedUsers ?? []), ...(committedBot.config.blockedUsers ?? [])])],
      });
    }
    republishResolvedAllowedUsersDescriptor(larkAppId, committedBot.resolvedAllowedUsers);
  }
  const removed = { chat: r.result.chat, global: r.result.global, globalTalk: r.result.globalTalk };
  logger.info(`[grant:${larkAppId}] revoke chat=${chatId} ${openId} removed=${JSON.stringify(removed)}`);
  return { ok: true, removed };
}
