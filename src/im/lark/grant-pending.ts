/**
 * 授权申请的状态表（per bot:chat:target）。两个职责合一：
 *  - nonce 防旧卡重放：每次发卡生成 nonce，卡片按钮带它；处置时校验仍匹配。
 *  - 节流：pending 期间 / denied 冷却期间，不重复弹卡。
 *
 * 持久化：按 bot 落盘到 `${dataDir}/grant-pending-<appId>.json`，每次变更原子写，首次访问
 * 某个 bot 时懒加载。daemon 重启前发出、管理员还没处置的授权卡，重启后照样能点——nonce、
 * 卡上暂存的有效期/额度、授权后要重放的原始消息都还在（以前纯内存，重启后点旧卡只会提示失效）。
 *  - 只落「已确认送达」的 pending（发卡成功后由调用方 markPendingDelivered）：发卡途中重启时，
 *    磁盘上不会留下一条没人看得到的 pending，否则申请人会被白白节流到 STALE_PENDING_MS。
 *  - denied 冷却一并落盘，重启不会让刚被拒的人立刻再弹卡。
 *  - 过期条目（denied 冷却已过 / pending 超过 STALE_PENDING_MS 未处置）加载时直接丢弃，与内存
 *    回收同一条规则（isExpired），所以内存里顺手回收的条目不必单独回写。
 *  - 核销（授权 / 拒绝 / 改限制）先落盘再生效：落不了盘就回滚并让调用方拒绝本次处置，
 *    不能出现「卡已显示处置完、重启后旧 nonce 又能点」（见 persist 的 revoking）。
 *  - 文件读不出 / 损坏时按空表处理（损坏文件被隔离，见 utils/json-file.ts）：旧卡失效、节流清零，
 *    不会凭空放行任何人。
 * owner 私聊发卡名额（tryReserveOwnerDmSlot）仍是纯内存：只是限流，重启清零无害。
 */
import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../../config.js';
import { DEFAULT_GRANT_DURATION_MS, DEFAULT_GRANT_QUOTA } from '../../services/grant-policy.js';
import { atomicWriteFileSync } from '../../utils/atomic-write.js';
import { BoundedMap } from '../../utils/bounded-map.js';
import { errorMessage } from '../../utils/error-message.js';
import { isJsonObject, readJsonFileSoft } from '../../utils/json-file.js';
import { logger } from '../../utils/logger.js';

const DENY_COOLDOWN_MS = 10 * 60 * 1000;
/** pending 卡超过此窗口仍未处置即视作废弃（owner 一直没点），可回收。
 *  远大于一次正常授权交互所需时间，正常流程不会被误删。 */
const STALE_PENDING_MS = 24 * 60 * 60 * 1000;
/** 回收节流：每个表已无用条目（denied 冷却已过 / pending 已废弃）的清扫
 *  最多每分钟跑一次，避免在热路径上对全表做 O(n) 扫描。 */
const PRUNE_INTERVAL_MS = 60 * 1000;

const FILE_PREFIX = 'grant-pending-';
const FILE_SUFFIX = '.json';
const FILE_VERSION = 1;
/** 同一张卡上每个目标最多暂存这么多条待批期间的后续消息（holdPendingMessage），超出的不再暂存。 */
export const MAX_HELD_GRANT_MESSAGES = 20;
/**
 * 跨 target 的全局到达顺序号键，盖在每条暂存事件快照上并随 pending 落盘。
 * 多目标卡（如 /grant @A @B）的 heldMessages 按 target 分桶，claim 时必须按这个单调序号
 * 归并才能还原全局到达顺序，不能用 target 数组顺序或毫秒 create_time（同毫秒 / 时钟不可靠）。
 * 该键只存在于暂存快照内部，claim 交回重放前会剥离，不进入业务事件。
 */
export const HOLD_ORDER_KEY = '__botmuxHoldSeq';
/** 每个 bot 的下一个顺序号高水位；重启后从盘上快照的最大序号重建。 */
const holdSeqHighWater = new Map<string, number>();

function holdSeqOf(messageData: any): number | undefined {
  const seq = messageData?.[HOLD_ORDER_KEY];
  return typeof seq === 'number' && Number.isSafeInteger(seq) && seq > 0 ? seq : undefined;
}

/** 首次使用时从当前表（可能刚从磁盘加载）扫描最大序号，保证重启后不与旧快照撞号。 */
function ensureHoldSeqHighWater(larkAppId: string, map: Map<string, Entry>): number {
  const cached = holdSeqHighWater.get(larkAppId);
  if (cached !== undefined) return cached;
  let high = 0;
  for (const entry of map.values()) {
    if (entry.state !== 'pending') continue;
    for (const candidate of [entry.messageData, ...(entry.heldMessages ?? [])]) {
      const seq = holdSeqOf(candidate);
      if (seq !== undefined && seq > high) high = seq;
    }
  }
  holdSeqHighWater.set(larkAppId, high);
  return high;
}

/** 取下一个全局序号（不写对象）。 */
function nextHoldSeq(larkAppId: string, map: Map<string, Entry>): number {
  const next = ensureHoldSeqHighWater(larkAppId, map) + 1;
  holdSeqHighWater.set(larkAppId, next);
  return next;
}

/** 返回盖了序号的浅拷贝，绝不突变调用方传入的原始事件（它可能还在入站链路/测试夹具里）。
 *  对象不可扩展时退回原对象，仅损失跨 target 排序保证，不影响单 target FIFO。 */
function withHoldSeq(messageData: any, seq: number): any {
  if (messageData && typeof messageData === 'object') {
    try {
      return { ...messageData, [HOLD_ORDER_KEY]: seq };
    } catch {
      return messageData;
    }
  }
  return messageData;
}

/** 编辑替换时把旧序号带到新快照的拷贝上，保留原到达位。 */
function withCarriedSeq(messageData: any, seq: number | undefined): any {
  if (seq === undefined) return messageData;
  return withHoldSeq(messageData, seq);
}

type Entry = {
  state: 'pending' | 'denied';
  nonce?: string;
  ts: number;
  quota?: number;
  durationMs?: number;
  messageData?: any;
  /** 待处理期间同一发送方又来、被节流挡下的消息，按到达顺序；批准后跟在 messageData 后重放。
   *  随 pending 落盘；旧版本读文件时忽略这个字段。 */
  heldMessages?: any[];
  /** 卡片已确认送达。只有送达的 pending 才落盘（denied 不看这个字段）。 */
  delivered?: boolean;
  /** 卡片作为申请人那条消息的回复发在原会话里：卡片本身就写着在等管理员处理，申请人看得见，
   *  待处理期间再来找 bot 不另发「还在等」文字。转投管理员私聊的卡申请人看不见，不带这个标记。
   *  随 pending 落盘，daemon 重启后照样生效；旧版本读文件时忽略这个字段。 */
  shownToRequester?: boolean;
  /** 仅内存：该 pending 属于哪个发起代次，用于自身失败后的栅栏回滚；持久化/重启不保留。 */
  requestGeneration?: number;
  /** 仅内存：被新卡替换的最近可恢复 pending 链；用于新卡失败时恢复原 nonce，不重复发卡。 */
  superseded?: Entry;
};
type PersistedFile = { version: unknown; entries: Record<string, unknown> };

/** larkAppId → (chat:target → Entry)。按 bot 分表，一个 bot 一个文件。 */
const tables = new Map<string, Map<string, Entry>>();

/**
 * 同一 (bot, chat, target) 上所有授权申请准备共用的单调代次。
 *
 * `/grant` 需要先做远程身份解析，自助/ask 则会同步开 pending；两条路径都经过这里，
 * 卡片 approve/deny/clear 也使旧准备失效。active 只用于让仍在 await 的旧调用看到自己的
 * 失效墓碑；最后一个活跃调用退出后即删除，map 不随历史目标数增长。
 */
export interface GrantRequestPreparation {
  larkAppId: string;
  chatId: string;
  targetIds: string[];
  id: number;
  /** /grant 可在等待后重新提交；self/ask 被替换后只能退休。 */
  recoverable: boolean;
}
type GrantGenerationEntry = {
  latest: number;
  active: Set<number>;
  /** active 中具备 standby 重提交能力的 /grant 准备；self/ask 不在此集合。 */
  recoverable: Set<number>;
  waiters: Set<() => void>;
  /** 已送达/权威处置形成的永久退休线；只有没有任何活跃准备时才随条目一起回收。 */
  retiredThrough: number;
};
const grantGenerations = new Map<string, GrantGenerationEntry>();
let nextGrantGeneration = 0;
const grantGenerationKey = (appId: string, chatId: string, target: string) => JSON.stringify([appId, chatId, target]);

function notifyGrantRequestPreparationWaiters(larkAppId: string, chatId: string, targetIds: string[]): void {
  for (const target of new Set(targetIds)) {
    const entry = grantGenerations.get(grantGenerationKey(larkAppId, chatId, target));
    if (!entry) continue;
    const waiters = [...entry.waiters];
    entry.waiters.clear();
    for (const wake of waiters) wake();
  }
}

function dedupeTargets(targets: string[]): string[] {
  if (targets.length <= 1) return [...targets];
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const target of targets) {
    if (seen.has(target)) continue;
    seen.add(target);
    unique.push(target);
  }
  return unique;
}

/** 同步发布一批目标的最新准备代次；同一 id 跨目标共享，支持整卡 all-or-nothing。 */
export function beginGrantRequestPreparation(
  larkAppId: string, chatId: string, targetIds: string[],
  options: { recoverable?: boolean } = {},
): GrantRequestPreparation {
  const uniqueTargets = dedupeTargets(targetIds);
  const id = ++nextGrantGeneration;
  for (const target of uniqueTargets) {
    const k = grantGenerationKey(larkAppId, chatId, target);
    const entry = grantGenerations.get(k) ?? {
      latest: 0,
      active: new Set<number>(),
      recoverable: new Set<number>(),
      waiters: new Set<() => void>(),
      retiredThrough: 0,
    };
    entry.latest = id;
    entry.active.add(id);
    if (options.recoverable === true) entry.recoverable.add(id);
    grantGenerations.set(k, entry);
  }
  notifyGrantRequestPreparationWaiters(larkAppId, chatId, uniqueTargets);
  return { larkAppId, chatId, targetIds: uniqueTargets, id, recoverable: options.recoverable === true };
}

export function isGrantRequestPreparationCurrent(preparation: GrantRequestPreparation): boolean {
  return preparation.targetIds.every(target => {
    const entry = grantGenerations.get(grantGenerationKey(
      preparation.larkAppId, preparation.chatId, target,
    ));
    return entry?.latest === preparation.id && entry.active.has(preparation.id);
  });
}

/** 是否有仍在执行、且能合法淘汰本准备的较新发起方；已完成或已终结的 latest 不算。 */
export function hasNewerActiveGrantRequestPreparation(preparation: GrantRequestPreparation): boolean {
  return preparation.targetIds.some(target => {
    const entry = grantGenerations.get(grantGenerationKey(
      preparation.larkAppId, preparation.chatId, target,
    ));
    return !!entry && entry.latest > preparation.id && entry.active.has(entry.latest);
  });
}

/** 等待任一目标的活跃/权威状态变化；调用方醒来后必须重新检查 current/hasNewer。 */
export function waitForGrantRequestPreparationChange(
  preparation: GrantRequestPreparation,
): Promise<void> {
  const entries = [...new Set(preparation.targetIds.map(target =>
    grantGenerations.get(grantGenerationKey(preparation.larkAppId, preparation.chatId, target)),
  ))];
  if (entries.some(entry => !entry)) return Promise.resolve();
  const liveEntries = entries as GrantGenerationEntry[];
  return new Promise(resolve => {
    let done = false;
    const wake = (): void => {
      if (done) return;
      done = true;
      for (const entry of liveEntries) entry.waiters.delete(wake);
      resolve();
    };
    for (const entry of liveEntries) entry.waiters.add(wake);
  });
}

export function finishGrantRequestPreparation(preparation: GrantRequestPreparation): void {
  for (const target of dedupeTargets(preparation.targetIds)) {
    const k = grantGenerationKey(preparation.larkAppId, preparation.chatId, target);
    const entry = grantGenerations.get(k);
    if (!entry) continue;
    entry.active.delete(preparation.id);
    entry.recoverable.delete(preparation.id);
    notifyGrantRequestPreparationWaiters(preparation.larkAppId, preparation.chatId, [target]);
    if (entry.active.size === 0) grantGenerations.delete(k);
  }
}

/** approve/deny/clear/限制变更等权威写入使仍在解析的旧准备失效；无活跃准备时不留状态。 */
function invalidateGrantRequestPreparations(larkAppId: string, chatId: string, targetIds: string[]): void {
  const uniqueTargets = dedupeTargets(targetIds);
  const id = ++nextGrantGeneration;
  for (const target of uniqueTargets) {
    const entry = grantGenerations.get(grantGenerationKey(larkAppId, chatId, target));
    if (entry) {
      entry.latest = id;
      entry.retiredThrough = Math.max(entry.retiredThrough, id);
    }
  }
  notifyGrantRequestPreparationWaiters(larkAppId, chatId, uniqueTargets);
}

/** 找最近一个未过期且仍在准备/交付、或已经实际送达的被替换 pending；已退出且未送达或已过期的快照不可恢复。 */
function findRestorableSupersededEntry(
  entry: Entry | undefined, generation: GrantGenerationEntry | undefined, now: number,
): Entry | undefined {
  for (let candidate = entry; candidate; candidate = candidate.superseded) {
    if (candidate.state !== 'pending' || isExpired(candidate, now)) continue;
    const id = candidate.requestGeneration;
    if (candidate.delivered === true || (id !== undefined && generation?.active.has(id))) return candidate;
  }
  return undefined;
}

/** 将新卡发卡期间新挂入的 heldMessages 合并回被恢复的旧卡，避免回滚丢消息或误报整批 withdrawn。 */
function mergeHeldMessagesIntoRestored(
  larkAppId: string, k: string, restored: Entry, failedEntry: Entry,
): void {
  const incoming = failedEntry.heldMessages;
  if (!incoming?.length) return;
  const existingHeld = restored.heldMessages ? [...restored.heldMessages] : [];
  const seenIds = new Set<string>();
  const seenRefs = new Set<unknown>();
  for (const m of [restored.messageData, ...existingHeld]) {
    if (!m) continue;
    seenRefs.add(m);
    const id = m?.message?.message_id;
    if (id) seenIds.add(id);
  }
  const additions: any[] = [];
  for (const m of incoming) {
    if (!m || seenRefs.has(m)) continue;
    const id = m?.message?.message_id;
    if (id && seenIds.has(id)) continue;
    seenRefs.add(m);
    if (id) seenIds.add(id);
    additions.push(m);
  }
  if (!additions.length) return;
  const available = Math.max(0, MAX_HELD_GRANT_MESSAGES - existingHeld.length);
  const kept = additions.slice(0, available);
  const dropped = additions.slice(available);
  if (kept.length) {
    restored.heldMessages = [...existingHeld, ...kept];
  }
  logHeldDrop(larkAppId, k, dropped, 'withdrawn');
}

/** 发起方自身失败且仍是 latest 时，把栅栏交还给最新仍存活的旧准备；权威终态不会经过这里。
 *  返回是否恢复了被替换的旧 pending。 */
function rollbackFailedGrantRequestPreparation(
  larkAppId: string, chatId: string, target: string, failedEntry: Entry,
): boolean {
  const failedGeneration = failedEntry.requestGeneration;
  if (failedGeneration === undefined) return false;
  const k = grantGenerationKey(larkAppId, chatId, target);
  const entry = grantGenerations.get(k);
  if (entry && entry.latest !== failedGeneration) return false;

  const now = Date.now();
  // 优先恢复被替换时仍在发送、或后来已确认送达且未过期的原卡，让迟到的 markDelivered 使用原 nonce。
  // 同步 openPending/openPendingMulti 会在 finally 里清理空的 grantGenerations，
  // 此时 entry === undefined，仍需恢复已送达的旧卡并回写落盘。
  const restored = findRestorableSupersededEntry(failedEntry.superseded, entry, now);
  if (restored) {
    const tableKey = key(chatId, target);
    mergeHeldMessagesIntoRestored(larkAppId, tableKey, restored, failedEntry);
    tableFor(larkAppId).set(tableKey, restored);
    if (entry) {
      if (restored.requestGeneration !== undefined) {
        entry.latest = restored.requestGeneration;
        if (restored.delivered === true) {
          entry.retiredThrough = Math.max(entry.retiredThrough, restored.requestGeneration);
        }
      } else if (restored.delivered === true) {
        // 重启从磁盘加载的已送达旧卡无内存代次：分配新的单调退休代次，
        // 使已失败准备不再 current，并阻止旧 recoverable 准备越过这张已送达旧卡复活。
        const retiredId = ++nextGrantGeneration;
        entry.latest = retiredId;
        entry.retiredThrough = Math.max(entry.retiredThrough, retiredId);
      }
    }
    if (isPersisted(restored)) persist(larkAppId, false);
    if (entry) {
      notifyGrantRequestPreparationWaiters(larkAppId, chatId, [target]);
      if (entry.active.size === 0) grantGenerations.delete(k);
    }
    return true;
  }

  if (!entry) return false;

  const surviving = [...entry.active].filter(id =>
    id !== failedGeneration && id > entry.retiredThrough && entry.recoverable.has(id));
  // 没有合格后继时停在退休高水位，绝不能跨过此前的送达/审批去复活更老命令。
  entry.latest = surviving.length ? Math.max(...surviving) : entry.retiredThrough;
  notifyGrantRequestPreparationWaiters(larkAppId, chatId, [target]);
  if (entry.active.size === 0) grantGenerations.delete(k);
  return false;
}

/** 核销既写不进也删不掉文件的 bot：盘上可能还留着已失效的 nonce（如新卡顶掉旧卡时没撤成功），
 *  在下一次 fsync 过的核销写 / 删文件成功之前，这个 bot 的任何核销都必须先落盘成功，哪怕处置的是
 *  未落盘的卡。普通的送达写不算：它没 fsync，掉电后旧文件（连同旧 nonce）可能回来。 */
const unrevokedOnDisk = new Set<string>();
let lastPrunedAt = 0;
let lastOwnerDmPrunedAt = 0;

/** 向后兼容的 (chatId, target) 复合键编码：标准不含 `:` 且不以 `[` 开头的 ID 保持 `${c}:${t}`，
 *  其余编码为 `JSON.stringify([c, t])`，两类键空间严格不相交且免疫分隔符碰撞。 */
function key(c: string, t: string): string {
  if (!c.includes(':') && !t.includes(':') && !c.startsWith('[')) {
    return `${c}:${t}`;
  }
  return JSON.stringify([c, t]);
}

function parseTableKey(k: string): [string, string] {
  if (k.startsWith('[')) {
    try {
      const parsed = JSON.parse(k);
      if (Array.isArray(parsed) && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
        return [parsed[0], parsed[1]];
      }
    } catch {
      // fall through to legacy split
    }
  }
  const sep = k.indexOf(':');
  if (sep < 0) return [k, ''];
  return [k.slice(0, sep), k.slice(sep + 1)];
}

function isValidQuota(quota: unknown): quota is number {
  return typeof quota === 'number' && Number.isSafeInteger(quota) && quota > 0;
}

function isValidDurationMs(durationMs: unknown): durationMs is number {
  return typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0;
}

function filePathFor(larkAppId: string): string {
  // appId 来自 bots.json（cli_xxx）；编码一下，异常值里的 `/` 也逃不出 dataDir。
  return join(config.session.dataDir, `${FILE_PREFIX}${encodeURIComponent(larkAppId)}${FILE_SUFFIX}`);
}

function isExpired(e: Entry, now: number): boolean {
  return now - e.ts >= (e.state === 'denied' ? DENY_COOLDOWN_MS : STALE_PENDING_MS);
}

/** 读取未过期的 pending 条目；命中已过期条目时即时回收并记录丢弃日志（与 throttleReason 同口径）。 */
function getActivePending(
  map: Map<string, Entry>,
  larkAppId: string,
  k: string,
  now: number,
): Entry | undefined {
  const e = map.get(k);
  if (!e) return undefined;
  if (isExpired(e, now)) {
    logHeldDrop(larkAppId, k, e.heldMessages, 'expired');
    map.delete(k);
    return undefined;
  }
  return e.state === 'pending' ? e : undefined;
}

function isPersisted(e: Entry): boolean {
  return e.state === 'denied' || e.delivered === true;
}

/** 暂存消息被丢掉（拒绝 / 撤卡 / 过期 / 转挂到新卡时超出上限）时记一条 info：发送方那边显示已发出，
 *  这是对账时能找到这些消息的唯一线索。 */
function logHeldDrop(larkAppId: string, k: string, held: any[] | undefined, reason: string): void {
  if (!held?.length) return;
  const [chatId, target] = parseTableKey(k);
  const ids = held.map(m => String(m?.message?.message_id ?? '?').substring(0, 12)).join(',');
  logger.info(`[grant-pending:${larkAppId}] dropping ${held.length} held message(s) from ${target.substring(0, 12)} in ${chatId.substring(0, 12)} (${reason}): ${ids}`);
}

/** 磁盘条目 → 内存条目；形状不对返回 null（整条丢弃）。 */
function parseEntry(raw: unknown): Entry | null {
  if (!isJsonObject(raw)) return null;
  const { state, nonce, ts, quota, durationMs, messageData, heldMessages, shownToRequester } = raw;
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return null;
  if (state === 'denied') return { state, ts };
  if (state !== 'pending' || typeof nonce !== 'string' || !nonce) return null;
  // 字段缺省 = 不限额 / 永久。值损坏时不能退化成缺省（等于放大授权），整条丢弃 → 旧卡失效。
  if (quota !== undefined && !isValidQuota(quota)) return null;
  if (durationMs !== undefined && !isValidDurationMs(durationMs)) return null;
  const e: Entry = { state, nonce, ts, delivered: true };
  if (quota !== undefined) e.quota = quota;
  if (durationMs !== undefined) e.durationMs = durationMs;
  if (shownToRequester === true) e.shownToRequester = true;
  // 重放用的原始消息只是锦上添花：坏了就不重放，卡片照样能点。
  if (isJsonObject(messageData)) e.messageData = messageData;
  if (Array.isArray(heldMessages)) {
    const held = heldMessages.filter(isJsonObject).slice(0, MAX_HELD_GRANT_MESSAGES);
    if (held.length) e.heldMessages = held;
  }
  return e;
}

function load(larkAppId: string): Map<string, Entry> {
  const map = new Map<string, Entry>();
  const path = filePathFor(larkAppId);
  const data = readJsonFileSoft<PersistedFile | null>(path, {
    fallback: () => null,
    validate: (v): v is PersistedFile => isJsonObject(v) && isJsonObject(v.entries),
    label: 'grant-pending',
  });
  if (!data) return map;
  if (data.version !== FILE_VERSION) {
    logger.warn(`[grant-pending:${larkAppId}] ignoring ${path}: unsupported version ${String(data.version)}`);
    return map;
  }
  const now = Date.now();
  let malformed = 0;
  for (const [k, raw] of Object.entries(data.entries)) {
    const e = parseEntry(raw);
    if (!e) { malformed++; continue; }
    if (!isExpired(e, now)) map.set(k, e);
    else logHeldDrop(larkAppId, k, e.heldMessages, 'expired');
  }
  if (malformed > 0) logger.warn(`[grant-pending:${larkAppId}] dropped ${malformed} malformed entries from ${path}`);
  return map;
}

/** 取某个 bot 的表；该 bot 首次访问时从磁盘加载。 */
function tableFor(larkAppId: string): Map<string, Entry> {
  let map = tables.get(larkAppId);
  if (!map) {
    map = load(larkAppId);
    tables.set(larkAppId, map);
  }
  return map;
}

function serialize(map: Map<string, Entry>, withMessageData: boolean): string {
  const entries: Record<string, unknown> = Object.create(null);
  for (const [k, e] of map) {
    if (!isPersisted(e)) continue;
    entries[k] = e.state === 'denied'
      ? { state: e.state, ts: e.ts }
      : {
          state: e.state,
          nonce: e.nonce,
          ts: e.ts,
          quota: e.quota,
          durationMs: e.durationMs,
          ...(e.shownToRequester ? { shownToRequester: true } : {}),
          ...(withMessageData && e.messageData !== undefined ? { messageData: e.messageData } : {}),
          ...(withMessageData && e.heldMessages?.length ? { heldMessages: e.heldMessages } : {}),
        };
  }
  return `${JSON.stringify({ version: FILE_VERSION, entries })}\n`;
}

function errCode(err: unknown): string | undefined {
  return err && typeof err === 'object' && 'code' in err ? String((err as NodeJS.ErrnoException).code) : undefined;
}

function fsyncDir(path: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(dirname(path), 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** 处置这些条目前是否必须先把核销落盘：条目本身在盘上，或盘上可能残留已失效的 nonce。 */
function mustRevokeOnDisk(larkAppId: string, entries: Entry[]): boolean {
  return entries.some(isPersisted) || unrevokedOnDisk.has(larkAppId);
}

/**
 * 把某个 bot 的表整体回写，返回「磁盘上不会复活内存里已失效的 nonce」是否成立。
 *  - 新增（revoking=false，如卡片送达）写失败：旧文件只是少了这张新卡，依旧安全 → 告警，返回 true。
 *  - 核销（revoking=true）fsync 落盘：断电后也不会回到还留着旧 nonce 的快照。写失败时旧文件里还留着
 *    已失效的 nonce / 更宽的限制，重启后会复活：先删掉整个文件并 fsync 目录兜底（磁盘写满时 unlink
 *    照样能成功；代价是其它卡这段时间扛不过重启，下次写成功即恢复），连删都失败才返回 false，由调用方
 *    回滚、拒绝本次处置，并记入 unrevokedOnDisk。
 */
function persist(larkAppId: string, revoking: boolean): boolean {
  const map = tables.get(larkAppId);
  if (!map) return true;
  const path = filePathFor(larkAppId);
  try {
    let body: string;
    try {
      body = serialize(map, true);
    } catch (err) {
      // messageData 就是飞书推来的 JSON 事件，理论上必能序列化；万一不能，宁可丢掉重放也要保住卡片。
      logger.warn(`[grant-pending:${larkAppId}] messageData not serializable, persisting without replay payloads: ${errorMessage(err)}`);
      body = serialize(map, false);
    }
    mkdirSync(dirname(path), { recursive: true });
    // 含原始消息正文，按凭据级文件处理：0600、不跟随叶子 symlink。
    atomicWriteFileSync(path, body, { mode: 0o600, followTargetSymlink: false, durable: revoking });
    if (revoking) unrevokedOnDisk.delete(larkAppId);
    return true;
  } catch (err) {
    if (!revoking) {
      logger.warn(`[grant-pending:${larkAppId}] persist to ${path} failed; newly sent grant cards may not survive a restart: ${errorMessage(err)}`);
      return true;
    }
    try {
      try {
        unlinkSync(path);
      } catch (unlinkErr) {
        if (errCode(unlinkErr) !== 'ENOENT') throw unlinkErr;
      }
      fsyncDir(path);
    } catch (removeErr) {
      unrevokedOnDisk.add(larkAppId);
      logger.error(`[grant-pending:${larkAppId}] cannot persist nor remove ${path}; refusing the change so a handled card cannot revive after a restart: write=${errorMessage(err)} remove=${errorMessage(removeErr)}`);
      return false;
    }
    unrevokedOnDisk.delete(larkAppId);
    logger.warn(`[grant-pending:${larkAppId}] persist to ${path} failed, removed it instead (handled cards stay dead; other pending cards will not survive a restart until the next successful write): ${errorMessage(err)}`);
    return true;
  }
}

/** 落盘写入的结果：stale = nonce 不匹配 / 已处置；unsaved = 核销落不了盘，已回滚、本次处置未生效。 */
export type PendingWriteResult = 'ok' | 'stale' | 'unsaved';

/** 回收已无效条目，避免 table 随「不同未授权用户 × 群」无限增长。
 *  - denied：冷却已过 → 不再节流，纯属垃圾，删除（允许将来重新申请）。
 *  - pending：超过 STALE_PENDING_MS 仍未处置 → owner 已放弃，删除。
 *  按时间节流，最多每 PRUNE_INTERVAL_MS 全表扫一次（denied 的即时回收另由
 *  isThrottled 顺手做，这里兜住「再也没人 check」的残留条目）。 */
function pruneStale(now: number): void {
  if (now - lastPrunedAt < PRUNE_INTERVAL_MS) return;
  lastPrunedAt = now;
  for (const [larkAppId, map] of tables) {
    for (const [k, e] of map) {
      if (!isExpired(e, now)) continue;
      logHeldDrop(larkAppId, k, e.heldMessages, 'expired');
      map.delete(k);
    }
  }
  lastOwnerDmPrunedAt = now;
  pruneOwnerDmSent(now);
}

/** 开一张待处置的卡，返回 nonce。`quota` 为可选的消息额度（已解析），落授权时透传给 grant-store。
 *  `messageData` 为触发本次授权申请的原始飞书消息事件，授权成功后可重放，让用户无需再 @ 一遍。
 *  卡片发出去以后要调 markPendingDelivered，这条 pending 才会落盘、扛过 daemon 重启。 */
export function openPending(
  larkAppId: string,
  chatId: string,
  target: string,
  quota: number | undefined = DEFAULT_GRANT_QUOTA,
  messageData?: any,
  durationMs: number | undefined = DEFAULT_GRANT_DURATION_MS,
): string {
  return openPendingMulti(larkAppId, chatId, [target], quota, messageData, durationMs);
}

/** owner 一次 /grant 多个目标：同一张卡 → 多个 target 共用同一 nonce，
 *  owner 点一次范围即对全部目标生效。校验时每个 target 独立 checkNonce。
 *  `quota`（若有）对每个 target 各自生效（每人 N 条额度）。
 *  `messageData` 为触发本次授权申请的原始飞书消息事件，授权成功后可重放。 */
export function openPendingMulti(
  larkAppId: string,
  chatId: string,
  targets: string[],
  quota: number | undefined = DEFAULT_GRANT_QUOTA,
  messageData?: any,
  durationMs: number | undefined = DEFAULT_GRANT_DURATION_MS,
): string {
  const uniqueTargets = dedupeTargets(targets);
  // 自助 / ask 等同步开卡也发布同一代次，使仍在身份解析的旧 /grant 立即失效。
  const preparation = beginGrantRequestPreparation(larkAppId, chatId, uniqueTargets);
  try {
    return writePendingMulti(larkAppId, chatId, uniqueTargets, quota, messageData, durationMs, preparation.id);
  } finally {
    finishGrantRequestPreparation(preparation);
  }
}

/** /grant 远程解析后的同步提交：任一目标已有更新发起/审批代次时整卡放弃。 */
export function openPendingMultiIfCurrent(
  preparation: GrantRequestPreparation,
  quota: number | undefined = DEFAULT_GRANT_QUOTA,
  messageData?: any,
  durationMs: number | undefined = DEFAULT_GRANT_DURATION_MS,
): string | undefined {
  if (!isGrantRequestPreparationCurrent(preparation)) return undefined;
  return writePendingMulti(
    preparation.larkAppId, preparation.chatId, preparation.targetIds,
    quota, messageData, durationMs, preparation.id,
  );
}

/** 不写盘以外的同步状态写入；调用方负责选择/持有共享代次。 */
function writePendingMulti(
  larkAppId: string,
  chatId: string,
  targets: string[],
  quota: number | undefined,
  messageData: any,
  durationMs: number | undefined,
  requestGeneration: number,
): string {
  const uniqueTargets = dedupeTargets(targets);
  const nonce = randomUUID();
  const ts = Date.now();
  const map = tableFor(larkAppId);
  pruneStale(ts);
  // trigger 从首次入 pending 起就盖全局序号（存浅拷贝，不突变入站事件）：换卡时它会随转移
  // 进入 held，若此刻才补号，多个 target 的旧 trigger 无法还原真实跨 target 先后。
  const stampedMessageData = messageData !== undefined
    ? withHoldSeq(messageData, nextHoldSeq(larkAppId, map))
    : undefined;
  // 被新卡覆盖的旧条目可能已落盘（旧 nonce / denied）；新条目尚未送达不落盘，
  // 所以要回写一次把旧的抹掉，否则重启后旧卡复活。连文件都删不掉（persist 返回 false）时
  // 这里不回滚：能复活的只是同一批目标的旧授权卡 / 冷却，处置它仍需管理员，不会放大授权。
  // 顶掉的是还没处置的旧卡（如管理员没点卡、改发 /grant）时，旧卡的触发消息和暂存消息按到达顺序
  // 转挂到新卡上，批准新卡时照样重放，不随旧卡消失。
  let replacedPersisted = false;
  for (const target of uniqueTargets) {
    const k = key(chatId, target);
    const prev = map.get(k);
    if (prev && isPersisted(prev)) replacedPersisted = true;
    const prevExpired = !!prev && isExpired(prev, ts);
    if (prevExpired) logHeldDrop(larkAppId, k, prev.heldMessages, 'expired');
    const previousMessages = prev && !prevExpired && prev.state === 'pending'
      ? [prev.messageData, ...(prev.heldMessages ?? [])].filter(Boolean)
      : [];
    const superseded = findRestorableSupersededEntry(
      prev, grantGenerations.get(grantGenerationKey(larkAppId, chatId, target)), ts,
    );
    logHeldDrop(larkAppId, k, previousMessages.slice(MAX_HELD_GRANT_MESSAGES), 'replaced by a new card, hold list full');
    const retained = previousMessages.slice(0, MAX_HELD_GRANT_MESSAGES);
    if (stampedMessageData !== undefined) retained.push(stampedMessageData);
    // 同一个 message_id 只保留第一次到达的位置；尤其是旧卡暂存消息又成为新卡 trigger 时，
    // 不能把这条较旧消息挪到较新的消息后面。
    const seen = new Set<string>();
    const ordered = retained.filter(message => {
      const id = message?.message?.message_id;
      if (!id) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    if (stampedMessageData === undefined) {
      // owner /grant 没有可重放 trigger，沿用原结构：全部旧消息都在 held 中。
      map.set(k, {
        state: 'pending', nonce, ts, quota, durationMs, messageData: undefined, requestGeneration,
        ...(superseded ? { superseded } : {}),
        ...(ordered.length ? { heldMessages: ordered.slice(0, MAX_HELD_GRANT_MESSAGES) } : {}),
      });
      continue;
    }
    const [firstMessage, ...heldMessages] = ordered;
    map.set(k, {
      state: 'pending', nonce, ts, quota, durationMs, requestGeneration,
      ...(superseded ? { superseded } : {}),
      messageData: firstMessage,
      ...(heldMessages.length ? { heldMessages: heldMessages.slice(0, MAX_HELD_GRANT_MESSAGES) } : {}),
    });
  }
  // 盘上可能残留旧 nonce 时也趁这次写一遍，别等到处置时才撤（期间重启的话旧卡会复活）。
  if (replacedPersisted || unrevokedOnDisk.has(larkAppId)) persist(larkAppId, true);
  return nonce;
}

/** 卡片已送达（发卡 API 成功）→ 标记并落盘，从此这张卡能扛过 daemon 重启。
 *  只认未过期且 nonce 仍匹配的 pending：发卡期间已过期 / 已被处置 / 被新卡覆盖的条目不会被复活。 */
export function markPendingDelivered(
  larkAppId: string, chatId: string, targets: string[], nonce: string,
  opts: { shownToRequester?: boolean } = {},
): void {
  const uniqueTargets = dedupeTargets(targets);
  const now = Date.now();
  const map = tableFor(larkAppId);
  let changed = false;
  for (const target of uniqueTargets) {
    const e = getActivePending(map, larkAppId, key(chatId, target), now);
    if (!e) continue;
    if (e.nonce === nonce) {
      if (!e.delivered) {
        e.delivered = true;
        const generation = grantGenerations.get(grantGenerationKey(larkAppId, chatId, target));
        if (generation && e.requestGeneration !== undefined) {
          generation.retiredThrough = Math.max(generation.retiredThrough, e.requestGeneration);
        }
        if (opts.shownToRequester) e.shownToRequester = true;
        changed = true;
      }
      // 已确认送达后无需再保留旧卡回滚链，释放历史消息快照引用。
      delete e.superseded;
    } else {
      // 旧卡可能在新卡发送期间实际送达；只标记其未过期的内存快照，不提前替换当前 pending。
      for (let snapshot = e.superseded; snapshot; snapshot = snapshot.superseded) {
        if (snapshot.nonce !== nonce) continue;
        if (!isExpired(snapshot, now) && !snapshot.delivered) {
          snapshot.delivered = true;
          if (opts.shownToRequester) snapshot.shownToRequester = true;
        }
        break;
      }
    }
  }
  if (changed) {
    persist(larkAppId, false);
    notifyGrantRequestPreparationWaiters(larkAppId, chatId, uniqueTargets);
  }
}

/** 回读 pending 上挂的限制（owner 点授权按钮时用）。 */
export function getPendingGrantLimits(
  larkAppId: string,
  chatId: string,
  target: string,
): { quota?: number; durationMs?: number } | undefined {
  const e = getActivePending(tableFor(larkAppId), larkAppId, key(chatId, target), Date.now());
  return e ? { quota: e.quota, durationMs: e.durationMs } : undefined;
}

/** 同一张多目标卡共用一组限制；nonce 不匹配、已过期、目标为空或参数非法时拒绝暂存（stale）。
 *  已落盘的卡改限制落不了盘时回滚（unsaved）：否则重启后会按磁盘上的旧限制授权，旧限制可能更宽。 */
export function updatePendingGrantLimits(
  larkAppId: string,
  chatId: string,
  targets: string[],
  nonce: string,
  patch: { quota?: number | null; durationMs?: number | null },
): PendingWriteResult {
  const uniqueTargets = dedupeTargets(targets);
  if (!uniqueTargets.length) return 'stale';
  if ('quota' in patch && patch.quota !== null && patch.quota !== undefined && !isValidQuota(patch.quota)) {
    return 'stale';
  }
  if ('durationMs' in patch && patch.durationMs !== null && patch.durationMs !== undefined && !isValidDurationMs(patch.durationMs)) {
    return 'stale';
  }
  const now = Date.now();
  const map = tableFor(larkAppId);
  const entries = uniqueTargets.map(target => getActivePending(map, larkAppId, key(chatId, target), now));
  if (entries.some(e => !e || e.nonce !== nonce)) return 'stale';
  const before = (entries as Entry[]).map(e => ({ quota: e.quota, durationMs: e.durationMs }));
  for (const e of entries as Entry[]) {
    if ('quota' in patch) {
      if (patch.quota === null || patch.quota === undefined) delete e.quota;
      else e.quota = patch.quota;
    }
    if ('durationMs' in patch) {
      if (patch.durationMs === null || patch.durationMs === undefined) delete e.durationMs;
      else e.durationMs = patch.durationMs;
    }
  }
  if (mustRevokeOnDisk(larkAppId, entries as Entry[]) && !persist(larkAppId, true)) {
    (entries as Entry[]).forEach((e, i) => {
      delete e.quota;
      delete e.durationMs;
      if (before[i]!.quota !== undefined) e.quota = before[i]!.quota;
      if (before[i]!.durationMs !== undefined) e.durationMs = before[i]!.durationMs;
    });
    return 'unsaved';
  }
  // 能提交限制变更就证明卡片已经可操作；同时确认交付并释放旧卡回滚链，避免迟到发送失败撤销这张卡。
  let confirmedDelivery = false;
  for (const entry of entries as Entry[]) {
    if (!entry.delivered) {
      entry.delivered = true;
      confirmedDelivery = true;
    }
    delete entry.superseded;
  }
  if (confirmedDelivery) persist(larkAppId, false);
  invalidateGrantRequestPreparations(larkAppId, chatId, uniqueTargets);
  return 'ok';
}

/** claimPendingGrant 的结果：ok 时附带卡上暂存的限制 / 重放消息（取第一个目标）、各目标待处理期间
 *  暂存的消息（按目标顺序、各自按到达顺序），以及授权全部失败时的回滚。 */
export type PendingClaim =
  | {
      ok: true;
      quota?: number;
      durationMs?: number;
      messageData?: any;
      heldMessages?: any[];
      /** 授权全部落库失败时调用：把 pending 放回去，管理员可以再点原卡重试。 */
      restore: () => void;
    }
  | { ok: false; reason: Exclude<PendingWriteResult, 'ok'> };

/**
 * 管理员点「授权」：先核销整张卡的 nonce（内存 + 磁盘），再由调用方落授权。核销落不了盘就
 * 回滚、返回 unsaved，调用方不授权——否则旧 nonce 会在重启后复活，迟到的回调能再授权一次、
 * 把额度和有效期重置。
 */
export function claimPendingGrant(
  larkAppId: string,
  chatId: string,
  targets: string[],
  nonce: string,
): PendingClaim {
  const uniqueTargets = dedupeTargets(targets);
  const now = Date.now();
  const map = tableFor(larkAppId);
  const keys = uniqueTargets.map(target => key(chatId, target));
  const entries = keys.map(k => getActivePending(map, larkAppId, k, now));
  if (!entries.length || entries.some(e => !e || e.nonce !== nonce)) {
    return { ok: false, reason: 'stale' };
  }
  const claimed = entries as Entry[];
  for (const k of keys) map.delete(k);
  if (mustRevokeOnDisk(larkAppId, claimed) && !persist(larkAppId, true)) {
    keys.forEach((k, i) => map.set(k, claimed[i]!));
    return { ok: false, reason: 'unsaved' };
  }
  // 批准是权威终态：即使 pending 已从 map 删除，也要让仍在远程解析的旧发起方失效。
  invalidateGrantRequestPreparations(larkAppId, chatId, uniqueTargets);
  const first = claimed[0]!;
  const hasTrigger = claimed.some(e => e.messageData !== undefined && e.messageData !== null);
  const combined: any[] = [];
  for (const e of claimed) {
    if (e.messageData !== undefined && e.messageData !== null) combined.push(e.messageData);
    if (e.heldMessages?.length) {
      for (const m of e.heldMessages) {
        if (m !== undefined && m !== null) combined.push(m);
      }
    }
  }
  // 全部目标的 trigger 与 held 放在一起按全局序号归并：换卡后旧 trigger 已转入 held，
  // 多目标交错到达时也能还原全局顺序。全部带序号（本版本产生的数据）才排序；混有旧版本
  // 无序号快照时退回原顺序，避免给旧消息强加错误次序。
  let ordered = combined;
  if (combined.length > 1 && combined.every(m => holdSeqOf(m) !== undefined)) {
    ordered = [...combined].sort((a, b) => holdSeqOf(a)! - holdSeqOf(b)!);
  }
  // 按 message_id（无 message_id 时按全局序号/引用）保序去重，避免共享 trigger 被双倍重放。
  const seenMessageIds = new Set<string>();
  const seenSeqsWithoutId = new Set<number>();
  const seenRefs = new Set<unknown>();
  const deduped = ordered.filter((m) => {
    const id = m?.message?.message_id;
    if (id) {
      if (seenMessageIds.has(id)) return false;
      seenMessageIds.add(id);
      return true;
    }
    const seq = holdSeqOf(m);
    if (seq !== undefined) {
      if (seenSeqsWithoutId.has(seq)) return false;
      seenSeqsWithoutId.add(seq);
      return true;
    }
    if (seenRefs.has(m)) return false;
    seenRefs.add(m);
    return true;
  });
  // 剥离内部顺序号，重放事件保持原始形状（不把暂存簿记字段喂回入站管线）。
  const clean = deduped.map((m) => {
    if (m && typeof m === 'object' && HOLD_ORDER_KEY in m) {
      const clone = { ...m };
      delete clone[HOLD_ORDER_KEY];
      return clone;
    }
    return m;
  });
  // 保持 claim 契约：原本有 trigger 时，重放序列的第一条仍作为 messageData 返回
  // （card-handler 按 [messageData, ...held] 重放），其余进 held；全局排序后第一条可能
  // 来自其它 target 的更早消息，正好保证拼接结果即全局顺序。
  let messageData: any;
  let heldMessages: any[];
  if (hasTrigger) {
    messageData = clean[0];
    heldMessages = clean.slice(1);
  } else {
    messageData = undefined;
    heldMessages = clean;
  }
  let restoredOnce = false;
  return {
    ok: true,
    quota: first.quota,
    durationMs: first.durationMs,
    messageData,
    ...(heldMessages.length ? { heldMessages } : {}),
    restore: () => {
      if (restoredOnce) return;
      restoredOnce = true;
      const restoreNow = Date.now();
      let restored = false;
      let restoredPersisted = false;
      keys.forEach((k, i) => {
        const entry = claimed[i]!;
        if (isExpired(entry, restoreNow)) {
          logHeldDrop(larkAppId, k, entry.heldMessages, 'expired');
          return;
        }
        // 授权落库期间这个目标又开了新卡 / 被拒绝：以新的为准，不覆盖。
        if (map.has(k)) {
          logHeldDrop(larkAppId, k, entry.heldMessages, 'superseded while the grant was being saved');
          return;
        }
        map.set(k, entry);
        restored = true;
        if (isPersisted(entry)) restoredPersisted = true;
      });
      if (restored && restoredPersisted) persist(larkAppId, false);
    },
  };
}

/** 回读 pending 上挂的原始消息事件（授权成功后重放，让用户无需再 @ 一遍）。无 / 非 pending / 已过期 → undefined。 */
export function getPendingMessage(larkAppId: string, chatId: string, target: string): any {
  const e = getActivePending(tableFor(larkAppId), larkAppId, key(chatId, target), Date.now());
  return e ? e.messageData : undefined;
}

/** 同一 message_id 的快照是否逐字相同：相同才是飞书重推（幂等 duplicate），不同即编辑后重入。 */
function sameHeldSnapshot(a: any, b: any): boolean {
  try {
    return JSON.stringify(a?.message ?? a) === JSON.stringify(b?.message ?? b);
  } catch {
    return false;
  }
}

/** 待处理期间同一发送方又来的消息挂到这张 pending 上，批准后由 claimPendingGrant 交回重放。
 *  同一 message_id（含触发卡片的那条）不重复暂存，否则批准后会执行两次。已落盘的卡连同暂存消息一起回写，
 *  未送达的卡由 markPendingDelivered 一并写下。
 *  同 id 但正文变化（im.message.updated_v1 回读权威正文后重入）时，在原队列位置原地替换快照并保留
 *  原顺序号，保证批准后重放的是编辑后的最新正文，且不改变到达次序。 */
export function holdPendingMessage(
  larkAppId: string, chatId: string, target: string, messageData: any,
): 'held' | 'duplicate' | 'updated' | 'full' | 'not_pending' {
  const map = tableFor(larkAppId);
  const e = getActivePending(map, larkAppId, key(chatId, target), Date.now());
  if (!e) return 'not_pending';
  const held = e.heldMessages ?? [];
  const messageId = messageData?.message?.message_id;
  if (messageId) {
    // 触发消息本身被编辑：原地替换 trigger，顺序号语义上仍是最早的触发位。
    if (e.messageData?.message?.message_id === messageId) {
      if (sameHeldSnapshot(e.messageData, messageData)) return 'duplicate';
      // trigger 自带全局序号：编辑只换正文（存带原序号的拷贝，不突变入站事件）。
      e.messageData = withCarriedSeq(messageData, holdSeqOf(e.messageData));
      if (isPersisted(e)) persist(larkAppId, false);
      return 'updated';
    }
    const idx = held.findIndex(m => m?.message?.message_id === messageId);
    if (idx >= 0) {
      const existing = held[idx]!;
      if (sameHeldSnapshot(existing, messageData)) return 'duplicate';
      // 保留原顺序号：编辑不改到达位置，跨 target 归并次序不变。
      held[idx] = withCarriedSeq(messageData, holdSeqOf(existing));
      e.heldMessages = held;
      if (isPersisted(e)) persist(larkAppId, false);
      return 'updated';
    }
  }
  if (held.length >= MAX_HELD_GRANT_MESSAGES) return 'full';
  e.heldMessages = [...held, withHoldSeq(messageData, nextHoldSeq(larkAppId, map))];
  if (isPersisted(e)) persist(larkAppId, false);
  return 'held';
}

/** 卡片处置前校验：必须仍 pending、未过期且 nonce 匹配。 */
export function checkNonce(larkAppId: string, chatId: string, target: string, nonce: string): boolean {
  const e = getActivePending(tableFor(larkAppId), larkAppId, key(chatId, target), Date.now());
  return !!e && e.nonce === nonce;
}

/** 撤掉一条 pending（发卡失败回滚等），允许将来重新申请。已落盘的条目撤不掉盘时回滚并返回 false。
 *  调用方带 expectedNonce 时只撤自己那张卡，旧请求的失败不能删掉较新的 pending/denied。 */
export function clearPending(
  larkAppId: string, chatId: string, target: string, expectedNonce?: string,
): boolean {
  const map = tableFor(larkAppId);
  const k = key(chatId, target);
  const prev = map.get(k);
  if (!prev) return true;
  if (expectedNonce !== undefined) {
    if (prev.state !== 'pending' || prev.nonce !== expectedNonce) return true;
    // 成功回调（如限制变更）已证明卡片可见，迟到的发送失败不能把它从 owner 面前撤掉。
    if (prev.delivered === true) return true;
  }
  map.delete(k);
  if (mustRevokeOnDisk(larkAppId, [prev]) && !persist(larkAppId, true)) {
    map.set(k, prev);
    return false;
  }
  // nonce 限定的失败回滚只撤自己的状态；若它没有更新活跃后继，则交还给最新存活的旧准备。
  // 已送达卡、nonce 不匹配及 approve/deny 终态都在上方/此处被排除，不允许借失败清理复活旧命令。
  if (expectedNonce === undefined) {
    invalidateGrantRequestPreparations(larkAppId, chatId, [target]);
    logHeldDrop(larkAppId, k, prev.heldMessages, 'withdrawn');
  } else {
    const restored = rollbackFailedGrantRequestPreparation(larkAppId, chatId, target, prev);
    if (!restored) logHeldDrop(larkAppId, k, prev.heldMessages, 'withdrawn');
  }
  return true;
}

/** 拒绝 → 全部目标转 denied 冷却态（不清除），旧 nonce 失效，冷却期内不再弹卡。
 *  盘上有这些目标的条目（或可能残留旧 nonce）时是核销：fsync 落盘，落不了盘就整体回滚并返回
 *  false，调用方不应展示「已拒绝」。否则只是新增一条冷却记录，丢了也只是少节流一次，按普通写
 *  落盘、失败只告警——不能让每次拒绝都付 fsync 的代价（卡片回调在同步路径上）。 */
export function denyPending(larkAppId: string, chatId: string, targets: string[]): boolean {
  const uniqueTargets = dedupeTargets(targets);
  if (!uniqueTargets.length) return true;
  const now = Date.now();
  const map = tableFor(larkAppId);
  pruneStale(now);
  const keys = uniqueTargets.map(target => key(chatId, target));
  const prev = keys.map(k => map.get(k));
  const revoking = mustRevokeOnDisk(larkAppId, prev.filter((e): e is Entry => !!e));
  for (const k of keys) map.set(k, { state: 'denied', ts: now });
  if (!persist(larkAppId, revoking)) {
    keys.forEach((k, i) => {
      const p = prev[i];
      if (p) map.set(k, p);
      else map.delete(k);
    });
    return false;
  }
  keys.forEach((k, i) => logHeldDrop(larkAppId, k, prev[i]?.heldMessages, 'denied'));
  invalidateGrantRequestPreparations(larkAppId, chatId, uniqueTargets);
  return true;
}

export function markDenied(larkAppId: string, chatId: string, target: string): boolean {
  return denyPending(larkAppId, chatId, [target]);
}

/** 入口 A 节流判断：pending 中、或 denied 冷却未过 → true（不再发卡）。
 *  只需要「要不要发卡」的布尔；要给用户回话、需要区分「等 owner 处理」和「已被拒绝」时用
 *  throttleReason，对话路径给申请人的一次性提示用 claimThrottleNotice。 */
export function isThrottled(larkAppId: string, chatId: string, target: string): boolean {
  return throttleReason(larkAppId, chatId, target) !== null;
}

/**
 * 节流原因（null = 未节流，可发卡）。
 *
 * 与 isThrottled 的关系：后者是本函数的布尔化封装。拆开是因为两者的**消费方式**不同——
 * 只问「要不要发卡」时 pending 与 denied 混成一个 true 无害；而给人回话（ask 卡片点击的
 * toast、对话路径的 claimThrottleNotice）必须区分，混用会在 owner **已经拒绝**后仍告诉
 * 对方「等 owner 处理」，把已决事项说成待决（pi review F1）。
 *
 * 顺带回收无效条目（与旧 isThrottled 行为一致，不能丢）：废弃的 pending 过 24h、
 * 冷却已过的 denied，都即时删除，让同一发送方能重新申请。磁盘上的同一条加载时会按
 * 同一规则丢弃，所以这里不回写。
 */
export function throttleReason(
  larkAppId: string,
  chatId: string,
  target: string,
): 'pending' | 'denied' | null {
  const map = tableFor(larkAppId);
  const k = key(chatId, target);
  const e = map.get(k);
  if (!e) return null;
  // 废弃 pending（owner 一直没处置，或发卡失败残留）过 stale 窗口 → 本 key 即时回收，
  // 让同一发送方能重新申请。否则只有「别的 target 触发全表 prune」才会清（已送达的 pending
  // 落了盘，daemon 重启也清不掉），单一发送方反复 @ 会被永久静默压死、owner 永远看不到卡片。
  // 冷却已过的 denied 不再节流，且无任何用途 → 顺手删除，避免「每个被拒用户」永久占位。
  if (!isExpired(e, Date.now())) return e.state;
  logHeldDrop(larkAppId, k, e.heldMessages, 'expired');
  map.delete(k);
  return null;
}

/** 已就某个节流状态提示过申请人的记录：(bot, chat:target) → 状态实例（pending 按 nonce，
 *  denied 按拒绝时刻）。纯内存：重启后同一状态最多再提示一次，无害；有上限，不随申请人数无限增长。 */
const throttleNoticeMarks = new BoundedMap<string, string>(2000);

/**
 * 申请人在节流期间又来找 bot 时，要不要回一句「为什么没反应」——同一张申请卡（nonce）/ 同一次
 * 拒绝只返回一次原因，其余返回 null（继续静默）。提示没发出去时调返回的 release 退还，下次再提示；
 * release 只撤自己这次记下的标记，期间换了新卡 / 新拒绝写下的标记不受影响。
 *
 * pending 只认**已确认送达**的卡：卡还在发的途中就说「在等管理员处理」，发卡失败撤掉 pending 后
 * 这句话就是错的。
 */
export function claimThrottleNotice(
  larkAppId: string,
  chatId: string,
  target: string,
): { reason: 'pending' | 'denied'; release: () => void } | null {
  const reason = throttleReason(larkAppId, chatId, target);
  if (!reason) return null;
  const e = tableFor(larkAppId).get(key(chatId, target));
  // 卡还没确认送达（可能失败被撤）或申请人自己就看得见那张卡：都不另发提示。
  if (!e || (e.state === 'pending' && (e.delivered !== true || e.shownToRequester === true))) return null;
  const mark = e.state === 'pending' ? `pending:${e.nonce}` : `denied:${e.ts}`;
  const markKey = JSON.stringify([larkAppId, chatId, target]);
  if (throttleNoticeMarks.get(markKey) === mark) return null;
  throttleNoticeMarks.set(markKey, mark);
  return {
    reason,
    release: () => {
      if (throttleNoticeMarks.get(markKey) === mark) throttleNoticeMarks.delete(markKey);
    },
  };
}

/** owner 维度节流：转投 owner 私聊的申请卡，每个 (bot, owner) 滑动窗口内最多发这么多张。
 *  上面的 per (chat, target) 节流只挡「同一个人反复申请」；私聊转投后任何能看到 bot 的人
 *  都能让 owner 私聊收卡，需要再加一层总量上限，避免被大量不同申请人刷屏。 */
const OWNER_DM_WINDOW_MS = 60 * 60 * 1000;
export const OWNER_DM_MAX_PER_WINDOW = 20;
const ownerDmSent = new Map<string, number[]>();
const ownerDmKey = (larkAppId: string, ownerOpenId: string) => JSON.stringify([larkAppId, ownerOpenId]);

/** 申请占用一个 owner 私聊发卡名额：窗口内未满 → 记账并返回 true；已满 → false（本次不发）。 */
export function tryReserveOwnerDmSlot(larkAppId: string, ownerOpenId: string, now: number = Date.now()): boolean {
  if (now - lastOwnerDmPrunedAt >= PRUNE_INTERVAL_MS || now < lastOwnerDmPrunedAt) {
    lastOwnerDmPrunedAt = now;
    pruneOwnerDmSent(now);
  }
  const k = ownerDmKey(larkAppId, ownerOpenId);
  const recent = (ownerDmSent.get(k) ?? []).filter(ts => now - ts < OWNER_DM_WINDOW_MS);
  if (recent.length >= OWNER_DM_MAX_PER_WINDOW) {
    if (recent.length === 0) ownerDmSent.delete(k);
    else ownerDmSent.set(k, recent);
    return false;
  }
  recent.push(now);
  ownerDmSent.set(k, recent);
  return true;
}

/** 退还 tryReserveOwnerDmSlot 在 `reservedAt` 记下的名额：发送失败不能占用后续额度，
 *  否则持续故障会烧光窗口额度，恢复后同一 owner 的转投仍被挡到窗口滑过。 */
export function releaseOwnerDmSlot(larkAppId: string, ownerOpenId: string, reservedAt: number): void {
  const k = ownerDmKey(larkAppId, ownerOpenId);
  const recent = ownerDmSent.get(k);
  if (!recent) return;
  const i = recent.lastIndexOf(reservedAt);
  if (i >= 0) recent.splice(i, 1);
  if (recent.length === 0) ownerDmSent.delete(k);
}

function pruneOwnerDmSent(now: number): void {
  for (const [k, list] of ownerDmSent) {
    const recent = list.filter(ts => now - ts < OWNER_DM_WINDOW_MS);
    if (recent.length === 0) ownerDmSent.delete(k);
    else if (recent.length !== list.length) ownerDmSent.set(k, recent);
  }
}

/** 模拟 daemon 重启：丢掉全部内存状态，磁盘文件保留。 */
export function _simulateRestartForTest(): void {
  tables.clear();
  holdSeqHighWater.clear();
  for (const entry of grantGenerations.values()) {
    const waiters = [...entry.waiters];
    entry.waiters.clear();
    for (const wake of waiters) wake();
  }
  grantGenerations.clear();
  nextGrantGeneration = 0;
  unrevokedOnDisk.clear();
  ownerDmSent.clear();
  throttleNoticeMarks.clear();
  lastPrunedAt = 0;
  lastOwnerDmPrunedAt = 0;
}
/** 彻底清空：内存 + 当前 dataDir 下的全部落盘文件。 */
export function _resetForTest(): void {
  _simulateRestartForTest();
  let names: string[] = [];
  try { names = readdirSync(config.session.dataDir); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(FILE_PREFIX) || !name.endsWith(FILE_SUFFIX)) continue;
    try { unlinkSync(join(config.session.dataDir, name)); } catch { /* best effort */ }
  }
}
export function _tableSizeForTest(): number {
  let size = 0;
  for (const map of tables.values()) size += map.size;
  return size;
}
export function _filePathForTest(larkAppId: string): string { return filePathFor(larkAppId); }
export function _ownerDmKeyCountForTest(): number { return ownerDmSent.size; }
