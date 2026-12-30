/**
 * seen-message-store.ts — 跨重启的入站消息去重（按 message_id 持久化）。
 *
 * 为什么需要它：飞书长连接 (WS) 是 at-least-once，且每个事件只回**一帧** ACK——
 * 一旦 ACK 没及时回达（主机内存压力把事件循环卡住超过 ~3s 预算 / 网络抖动把那帧
 * ACK 丢了），飞书就按 15s / 5min / 1h / 6h（最多 4 次）重推同一条消息事件。
 *
 * event-dispatcher 原有的内存去重 (`eventClaims`, key=event_id, TTL 2h) 有两个缺口：
 *   1. **纯内存** —— daemon 重启 / 崩溃循环 / 被 OOM 杀掉一次，去重表就清空，之后任何
 *      重推都当新消息重新触发；
 *   2. **2h TTL** —— 盖不住 6h 那一档重推。
 * 此外它 key 用 `event_id ?? message_id`：`event_id` 标识「一次投递事件」，跨连接重投
 * 可能变；`message_id` 标识「消息」本身，对同一条逻辑消息恒定不变。要做「同一条消息
 * 只处理一次」，`message_id` 才是正确且充分的幂等键。
 *
 * 本 store 因此按 `message_id` **落盘**去重，TTL 8h 覆盖整条重推梯度 + 余量，重启后
 * 仍能挡住旧消息重放。每个 larkAppId 一份文件（key 已隐含 app 维度，且多 bot 各自
 * 独立、无跨进程写竞争）。
 *
 * 同步落盘的理由：`claimMessageOnce` 必须**全同步**返回（event-dispatcher 在 ACK 前的
 * 同步段里调用它，且依赖「claim + setImmediate 之间不 await」来保住同 anchor 消息的
 * 到达序）。落盘走 `atomicWriteFileSync`（tmp + rename，崩溃安全、无半截读），只在
 * 见到**新** message_id 时写一次快照；重复命中直接返回、不写盘。聊天桥接是人类节奏，
 * 每条新消息一次小快照写（个位数 ms）远在 3s ACK 预算之内。
 */
import { existsSync, readFileSync, mkdirSync, appendFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';

/** 8h —— 覆盖飞书 15s/5min/1h/6h 的全部重推档，外加余量。 */
const TTL_MS = 8 * 60 * 60_000;
/** 有界：超限按最旧（Map 迭代序即插入序）淘汰，防文件无界增长。 */
const MAX_ENTRIES = 5000;
/** 补收视野是 24h；证据不再受 8h 投递去重期和 5000 条实时表上限约束。 */
const CLAIM_EVIDENCE_TTL_MS = 24 * 60 * 60_000;
/** 追加写攒到多少条后做一次原子压缩，避免长驻进程的 sidecar 无限增长。 */
const EVIDENCE_COMPACT_WRITES = 1000;
const LISTENER_PREFLIGHT_PREFIX = 'listener-preflight-';

export interface RecallEvidenceScope {
  chatId?: string;
  domainScope?: string;
  tenantKey?: string;
  unscopedOnly?: boolean;
}

interface RecallEvidenceEntry {
  messageId: string;
  chatId: string;
  domainScope: string;
  unscopedAt?: number;
  tenants: Record<string, number>;
  latestAt: number;
}

interface ClaimEvidenceState {
  /** message_id → 认领时间；仅时间上限，不做条数淘汰。 */
  claims: Map<string, number>;
  /** 显式释放必须留墓碑，防止旧平铺 JSON 在下次启动时把认领复活。 */
  releases: Map<string, number>;
  /** 飞书权威确认的撤回/删除证据；与普通 delivery claim 分离，按 (domainScope, chatId, messageId) 隔离并支持多租户共存。 */
  recalls: Map<string, RecallEvidenceEntry>;
  pendingWrites: number;
  /** 本次从盘读到的、未被 sidecar 覆盖的旧格式证据，用于判断旧版是否可能已裁剪。 */
  legacy: { rawCount: number; latestAt?: number; activityAt?: number };
}

interface AppCache {
  /** message_id → 过期时间戳（ms）。 */
  map: Map<string, number>;
  evidence: ClaimEvidenceState;
  loaded: boolean;
}
const caches = new Map<string, AppCache>();

function fileFor(larkAppId: string): string {
  return join(config.session.dataDir, 'dedup', `seen-messages-${larkAppId}.json`);
}

function evidenceFileFor(larkAppId: string): string {
  return join(config.session.dataDir, 'dedup', `seen-message-evidence-${larkAppId}.ndjson`);
}

function applyEvidenceClaim(state: ClaimEvidenceState, messageId: string, at: number, allowEqualRelease: boolean): boolean {
  if (!messageId || messageId.startsWith(LISTENER_PREFLIGHT_PREFIX)) return false;
  const releasedAt = state.releases.get(messageId);
  if (releasedAt !== undefined && (releasedAt > at || (!allowEqualRelease && releasedAt === at))) return false;
  // 日志里的后一次同毫秒认领会覆盖前一次释放；压实只保留这个最终状态，不能在下次
  // reload 时让旧墓碑反过来吞掉新认领。原始平铺回收则用 allowEqualRelease=false，避免复活。
  let changed = false;
  if (allowEqualRelease && releasedAt === at) {
    state.releases.delete(messageId);
    changed = true;
  }
  if ((state.claims.get(messageId) ?? -Infinity) >= at) return changed;
  state.claims.set(messageId, at);
  return true;
}

function applyEvidenceRelease(state: ClaimEvidenceState, messageId: string, at: number): boolean {
  if (!messageId || messageId.startsWith(LISTENER_PREFLIGHT_PREFIX)) return false;
  if ((state.releases.get(messageId) ?? -Infinity) >= at) return false;
  if ((state.claims.get(messageId) ?? -Infinity) > at) return false;
  state.claims.delete(messageId);
  state.releases.set(messageId, at);
  return true;
}

function normalizeScopeToken(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function recallBucketKey(messageId: string, chatId: string, domainScope: string): string {
  return `${domainScope}\0${chatId}\0${messageId}`;
}

function applyEvidenceRecall(
  state: ClaimEvidenceState,
  messageId: string,
  at: number,
  chatId: string,
  domainScope: string,
  tenantKey: string,
): boolean {
  if (!messageId || messageId.startsWith(LISTENER_PREFLIGHT_PREFIX)) return false;
  const key = recallBucketKey(messageId, chatId, domainScope);
  let entry = state.recalls.get(key);
  let changed = false;
  if (!entry) {
    entry = { messageId, chatId, domainScope, tenants: {}, latestAt: at };
    changed = true;
  }
  if (tenantKey) {
    if ((entry.tenants[tenantKey] ?? -Infinity) >= at) return false;
    entry.tenants[tenantKey] = at;
    changed = true;
  } else {
    if ((entry.unscopedAt ?? -Infinity) >= at) return false;
    entry.unscopedAt = at;
    changed = true;
  }
  if (!changed) return false;
  entry.latestAt = Math.max(entry.latestAt, at);
  state.recalls.delete(key);
  state.recalls.set(key, entry);
  // Recall evidence is TTL-bounded (24h) and must not be evicted by the 5k
  // delivery-claim cap: dropping an unexpired tombstone can reopen a recalled
  // message after a later readback failure. Compaction removes expired entries.
  return true;
}

function readEvidence(larkAppId: string, now: number): ClaimEvidenceState {
  const state: ClaimEvidenceState = { claims: new Map(), releases: new Map(), recalls: new Map(), pendingWrites: 0, legacy: { rawCount: 0 } };
  const file = evidenceFileFor(larkAppId);
  if (!existsSync(file)) return state;
  try {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      try {
        const record = JSON.parse(line);
        const at = record?.at;
        const id = record?.id;
        if (record?.v !== 1 || typeof id !== 'string' || !Number.isSafeInteger(at) || at < now - CLAIM_EVIDENCE_TTL_MS) continue;
        if (record.kind === 'claim') applyEvidenceClaim(state, id, at, true);
        else if (record.kind === 'release') applyEvidenceRelease(state, id, at);
        else if (record.kind === 'recall' && !id.startsWith(LISTENER_PREFLIGHT_PREFIX)) {
          applyEvidenceRecall(
            state,
            id,
            at,
            normalizeScopeToken(record.chatId),
            normalizeScopeToken(record.domainScope),
            normalizeScopeToken(record.tenantKey),
          );
        }
      } catch { /* 单行损坏不抹掉其它仍可用的证据。 */ }
    }
  } catch (err) {
    logger.warn(`[seen-message-store] evidence load failed (${file}): ${err}`);
  }
  return state;
}

/** 启动回收后、以及每积累一批追加写后，把 24h 视野内的证据原子压实。 */
function compactEvidence(larkAppId: string, state: ClaimEvidenceState, now = Date.now()): void {
  const cutoff = now - CLAIM_EVIDENCE_TTL_MS;
  for (const [id, at] of state.claims) if (at < cutoff) state.claims.delete(id);
  for (const [id, at] of state.releases) if (at < cutoff) state.releases.delete(id);
  for (const [key, entry] of state.recalls) {
    if (entry.unscopedAt !== undefined && entry.unscopedAt < cutoff) delete entry.unscopedAt;
    let latestAt = entry.unscopedAt ?? -Infinity;
    let hasTenant = false;
    for (const [tenant, at] of Object.entries(entry.tenants)) {
      if (at < cutoff) delete entry.tenants[tenant];
      else {
        hasTenant = true;
        latestAt = Math.max(latestAt, at);
      }
    }
    if (entry.unscopedAt === undefined && !hasTenant) state.recalls.delete(key);
    else entry.latestAt = latestAt;
  }
  const lines: string[] = [];
  for (const [id, at] of state.claims) lines.push(JSON.stringify({ v: 1, kind: 'claim', id, at }));
  for (const [id, at] of state.releases) lines.push(JSON.stringify({ v: 1, kind: 'release', id, at }));
  for (const entry of state.recalls.values()) {
    const scopeFields = {
      ...(entry.chatId ? { chatId: entry.chatId } : {}),
      ...(entry.domainScope ? { domainScope: entry.domainScope } : {}),
    };
    if (entry.unscopedAt !== undefined) {
      lines.push(JSON.stringify({ v: 1, kind: 'recall', id: entry.messageId, at: entry.unscopedAt, ...scopeFields }));
    }
    for (const [tenantKey, at] of Object.entries(entry.tenants)) {
      lines.push(JSON.stringify({ v: 1, kind: 'recall', id: entry.messageId, at, ...scopeFields, tenantKey }));
    }
  }
  const file = evidenceFileFor(larkAppId);
  try {
    mkdirSync(dirname(file), { recursive: true });
    atomicWriteFileSync(file, lines.length > 0 ? `${lines.join('\n')}\n` : '');
    state.pendingWrites = 0;
  } catch (err) {
    logger.warn(`[seen-message-store] evidence compact failed (${file}): ${err}`);
  }
}

function appendEvidence(
  larkAppId: string,
  state: ClaimEvidenceState,
  kind: 'claim' | 'release' | 'recall',
  messageId: string,
  at: number,
  scope?: { chatId?: string; domainScope?: string; tenantKey?: string },
): void {
  const file = evidenceFileFor(larkAppId);
  const record: Record<string, unknown> = { v: 1, kind, id: messageId, at };
  if (scope?.chatId) record.chatId = scope.chatId;
  if (scope?.domainScope) record.domainScope = scope.domainScope;
  if (scope?.tenantKey) record.tenantKey = scope.tenantKey;
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(record)}\n`);
  } catch (err) {
    logger.warn(`[seen-message-store] evidence append failed (${file}): ${err}`);
  }
  state.pendingWrites += 1;
  if (state.pendingWrites >= EVIDENCE_COMPACT_WRITES) compactEvidence(larkAppId, state);
}

function recordEvidenceClaim(larkAppId: string, state: ClaimEvidenceState, messageId: string, at: number): void {
  if (applyEvidenceClaim(state, messageId, at, true)) appendEvidence(larkAppId, state, 'claim', messageId, at);
}

function recordEvidenceRelease(larkAppId: string, state: ClaimEvidenceState, messageId: string, at: number): void {
  if (applyEvidenceRelease(state, messageId, at)) appendEvidence(larkAppId, state, 'release', messageId, at);
}

/** 懒加载：先回收原始平铺 JSON 与 sidecar，再让任何后续裁剪写入发生。 */
function load(larkAppId: string): AppCache {
  const existing = caches.get(larkAppId);
  if (existing?.loaded) return existing;

  const map = new Map<string, number>();
  const file = fileFor(larkAppId);
  const now = Date.now();
  const evidence = readEvidence(larkAppId, now);
  let rawDeliveryCount = 0;
  let rawEntryCount = 0;
  let legacyLatestAt: number | undefined;
  let legacyActivityAt: number | undefined;
  try {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf-8'));
      // 兜底：只接受 `{ key: number }` 形态；数组/损坏内容当空表，绝不抛。
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, exp] of Object.entries(parsed)) {
          if (typeof exp !== 'number') continue;
          rawEntryCount += 1;
          if (exp > now) map.set(k, exp);
          const claimedAt = exp - TTL_MS;
          if (claimedAt < now - CLAIM_EVIDENCE_TTL_MS) continue;
          // preflight 不证明某条 delivery 已处理，但能证明旧版本当时确实活动过；
          // 它参与模糊性判断，绝不进入 24h delivery 去重证据。
          if (k.startsWith(LISTENER_PREFLIGHT_PREFIX)) {
            legacyActivityAt = Math.max(legacyActivityAt ?? -Infinity, claimedAt);
            continue;
          }
          rawDeliveryCount += 1;
          const releasedAt = evidence.releases.get(k);
          const covered = (releasedAt !== undefined && releasedAt >= claimedAt)
            || (evidence.claims.get(k) ?? -Infinity) >= claimedAt;
          if (!covered) {
            legacyLatestAt = Math.max(legacyLatestAt ?? -Infinity, claimedAt);
            legacyActivityAt = Math.max(legacyActivityAt ?? -Infinity, claimedAt);
            applyEvidenceClaim(evidence, k, claimedAt, false);
          }
        }
        // 空平铺文件没有条目时间可回收；mtime 只能证明旧格式文件曾被写入，不能
        // 伪造 delivery 覆盖起点，但足以在超过 TTL 时让模糊区间 fail-closed。
        if (rawEntryCount === 0) {
          const modifiedAt = statSync(file).mtimeMs;
          if (Number.isFinite(modifiedAt) && modifiedAt >= now - CLAIM_EVIDENCE_TTL_MS) {
            legacyActivityAt = Math.max(legacyActivityAt ?? -Infinity, modifiedAt);
          }
        }
      }
    }
  } catch (err) {
    logger.warn(`[seen-message-store] load failed (${file}): ${err}`);
  }

  if (legacyLatestAt !== undefined || legacyActivityAt !== undefined) {
    evidence.legacy = { rawCount: rawDeliveryCount, latestAt: legacyLatestAt, activityAt: legacyActivityAt };
  }
  const cache: AppCache = { map, evidence, loaded: true };
  caches.set(larkAppId, cache);
  // 必须在第一次 claimMessageOnce 触发平铺 prune + rewrite 之前，把回收结果独立落盘。
  if (legacyLatestAt !== undefined || existsSync(evidenceFileFor(larkAppId))) compactEvidence(larkAppId, evidence, now);
  return cache;
}

function persist(larkAppId: string, map: Map<string, number>): void {
  const file = fileFor(larkAppId);
  try {
    mkdirSync(dirname(file), { recursive: true });
    const obj: Record<string, number> = {};
    for (const [k, v] of map) obj[k] = v;
    atomicWriteFileSync(file, JSON.stringify(obj));
  } catch (err) {
    // 落盘失败不阻断处理：退化为「本进程内仍去重，但重启后这条不再被挡」，
    // 与未持久化前的旧行为一致，绝不因写盘失败丢消息。
    logger.warn(`[seen-message-store] persist failed (${file}): ${err}`);
  }
}

// Delivery claims and screening records share an atomic snapshot, with an
// independent entry budget for each so screening cannot evict a delivery.
function pruneAndCap(map: Map<string, number>, now: number, screening: boolean): void {
  let retained = 0;
  for (const [key, expiry] of map) {
    if (expiry <= now) map.delete(key);
    else if (key.startsWith(LISTENER_PREFLIGHT_PREFIX) === screening) retained++;
  }
  let excess = retained - MAX_ENTRIES;
  if (excess <= 0) return;
  for (const key of map.keys()) {
    if (key.startsWith(LISTENER_PREFLIGHT_PREFIX) !== screening) continue;
    map.delete(key);
    if (--excess === 0) break;
  }
}

/** 只读检查是否已经结算，供需要「先查准入、再决定是否终态丢弃」的入口避免重复外部查询。 */
export function hasClaimedMessage(
  larkAppId: string,
  messageId: string,
  now = Date.now(),
  options: { recoveryWindow24h?: boolean } = {},
): boolean {
  if (!messageId) return false;
  const cache = load(larkAppId);
  if (options.recoveryWindow24h) {
    const claimedAt = cache.evidence.claims.get(messageId);
    return claimedAt !== undefined && claimedAt >= now - CLAIM_EVIDENCE_TTL_MS;
  }
  const exp = cache.map.get(messageId);
  return !!exp && exp > now;
}

/**
 * `retainedSince` 仍描述 8h 实时去重表；`latestAt` 来自独立的 24h 补收证据，过期或
 * 5000 条实时表淘汰都不会抹掉。
 */
export function claimTimes(larkAppId: string, now = Date.now()): { retainedSince: number; latestAt?: number } {
  const cache = load(larkAppId);
  let retained = 0;
  let oldestExpiry = Infinity;
  for (const [key, expiry] of cache.map) {
    if (expiry <= now || key.startsWith(LISTENER_PREFLIGHT_PREFIX)) continue;
    retained += 1;
    oldestExpiry = Math.min(oldestExpiry, expiry);
  }
  let latestAt: number | undefined;
  for (const claimedAt of cache.evidence.claims.values()) {
    if (claimedAt < now - CLAIM_EVIDENCE_TTL_MS) continue;
    latestAt = Math.max(latestAt ?? -Infinity, claimedAt);
  }
  return {
    retainedSince: retained >= MAX_ENTRIES ? oldestExpiry - TTL_MS : now - TTL_MS,
    ...(latestAt !== undefined ? { latestAt } : {}),
  };
}

/**
 * 外来活动含旧格式证据时，能否已经发生过「旧进程自己裁掉过期/超限认领」。
 * 距我方最后存活不足一个 TTL 且未碰条数上限时，旧版没有时间/条件提前裁剪，证据完整。
 */
export function legacyEvidenceMayBeIncomplete(
  larkAppId: string,
  aliveAt: number | undefined,
  foreignAfter: number,
): boolean {
  const legacy = load(larkAppId).evidence.legacy;
  if (legacy.activityAt === undefined || legacy.activityAt <= foreignAfter) return false;
  if (legacy.rawCount >= MAX_ENTRIES || aliveAt === undefined) return true;
  return legacy.activityAt - aliveAt >= TTL_MS;
}

/** 24h 证据中严格晚于 after 的最早认领；用于寻找真实的外来覆盖起点。 */
export function firstClaimAtAfter(larkAppId: string, after: number, now = Date.now()): number | undefined {
  let first: number | undefined;
  for (const claimedAt of load(larkAppId).evidence.claims.values()) {
    if (claimedAt <= after || claimedAt < now - CLAIM_EVIDENCE_TTL_MS) continue;
    first = Math.min(first ?? Infinity, claimedAt);
  }
  return first;
}

/**
 * 首次见到此 `messageId` → 记录 + 落盘，返回 `true`（调用方应处理这条消息）。
 * 8h 内重复命中（飞书重推 / at-least-once 重复）→ 返回 `false`（重投，应丢弃）。
 * 空 `messageId` 无法去重 → 永远 `true`（绝不因缺 id 而误吞真实消息）。
 */
export function claimMessageOnce(larkAppId: string, messageId: string, now = Date.now()): boolean {
  if (!messageId) return true;
  const cache = load(larkAppId);
  const exp = cache.map.get(messageId);
  if (exp && exp > now) return false; // 命中未过期记录 → 重投
  pruneAndCap(cache.map, now, messageId.startsWith(LISTENER_PREFLIGHT_PREFIX));
  cache.map.set(messageId, now + TTL_MS);
  recordEvidenceClaim(larkAppId, cache.evidence, messageId, now);
  persist(larkAppId, cache.map);
  return true;
}

/** 记录飞书权威确认的撤回/删除证据；与普通投递 claim 分离，并按 (app, domain, chat, tenant?) 隔离。 */
export function recordRecalledMessage(
  larkAppId: string,
  messageId: string,
  scopeOrNow?: RecallEvidenceScope | number,
  nowArg?: number,
): void {
  if (!messageId || messageId.startsWith(LISTENER_PREFLIGHT_PREFIX)) return;
  const scope = typeof scopeOrNow === 'object' && scopeOrNow !== null ? scopeOrNow : undefined;
  const rawNow = typeof scopeOrNow === 'number' ? scopeOrNow : (nowArg ?? Date.now());
  if (!Number.isFinite(rawNow) || rawNow <= 0) return;
  const now = Math.trunc(rawNow);
  if (!Number.isSafeInteger(now) || now < Date.now() - CLAIM_EVIDENCE_TTL_MS) return;
  const chatId = normalizeScopeToken(scope?.chatId);
  const domainScope = normalizeScopeToken(scope?.domainScope);
  const tenantKey = normalizeScopeToken(scope?.tenantKey);
  const cache = load(larkAppId);
  if (!applyEvidenceRecall(cache.evidence, messageId, now, chatId, domainScope, tenantKey)) return;
  appendEvidence(larkAppId, cache.evidence, 'recall', messageId, now, {
    ...(chatId ? { chatId } : {}),
    ...(domainScope ? { domainScope } : {}),
    ...(tenantKey ? { tenantKey } : {}),
  });
}

/** 是否存在 24h 内的权威撤回证据；不读取普通 delivery claim，且严格匹配 (app, domain, chat, tenant?)。 */
export function hasRecalledMessage(
  larkAppId: string,
  messageId: string,
  scopeOrNow?: RecallEvidenceScope | number,
  nowArg?: number,
): boolean {
  if (!messageId) return false;
  const scope = typeof scopeOrNow === 'object' && scopeOrNow !== null ? scopeOrNow : undefined;
  const now = typeof scopeOrNow === 'number' ? scopeOrNow : (nowArg ?? Date.now());
  const chatId = normalizeScopeToken(scope?.chatId);
  const domainScope = normalizeScopeToken(scope?.domainScope);
  const tenantKey = normalizeScopeToken(scope?.tenantKey);
  const entry = load(larkAppId).evidence.recalls.get(recallBucketKey(messageId, chatId, domainScope));
  if (!entry) return false;
  const cutoff = now - CLAIM_EVIDENCE_TTL_MS;
  if (entry.unscopedAt !== undefined && entry.unscopedAt >= cutoff) return true;
  if (scope?.unscopedOnly) return false;
  if (tenantKey) {
    const at = entry.tenants[tenantKey];
    return at !== undefined && at >= cutoff;
  }
  for (const at of Object.values(entry.tenants)) {
    if (at >= cutoff) return true;
  }
  return false;
}

/**
 * Release a previously persisted delivery claim after a pre-admission failure
 * that is explicitly retryable (for example a precheck reply failure followed
 * by a non-admitting handler return). Without this, history polling would keep
 * treating the message as handled even though it was never marked triggered.
 */
export function releaseMessageClaim(larkAppId: string, messageId: string): void {
  if (!messageId) return;
  const cache = load(larkAppId);
  const hadLiveClaim = cache.map.has(messageId);
  const hadRecoveryClaim = cache.evidence.claims.has(messageId);
  if (!hadLiveClaim && !hadRecoveryClaim) return;
  cache.map.delete(messageId);
  recordEvidenceRelease(larkAppId, cache.evidence, messageId, Date.now());
  if (hadLiveClaim) persist(larkAppId, cache.map);
}

// Lark message IDs start with om_. Screening keys record its own state
// separately from the receive callback's delivery claim.
function listenerPreflightKey(state: 'pending' | 'rejected', messageId: string): string {
  return messageId ? `${LISTENER_PREFLIGHT_PREFIX}${state}:${messageId}` : '';
}

export function hasPendingListenerPreflight(larkAppId: string, messageId: string): boolean {
  return hasClaimedMessage(larkAppId, listenerPreflightKey('pending', messageId));
}

export function markListenerPreflightPending(larkAppId: string, messageId: string): void {
  claimMessageOnce(larkAppId, listenerPreflightKey('pending', messageId));
}

export function hasListenerPreflightRejection(larkAppId: string, messageId: string): boolean {
  return hasClaimedMessage(larkAppId, listenerPreflightKey('rejected', messageId));
}

export function markListenerPreflightRejected(larkAppId: string, messageId: string): void {
  if (!messageId) return;
  const cache = load(larkAppId);
  const now = Date.now();
  cache.map.delete(listenerPreflightKey('pending', messageId));
  pruneAndCap(cache.map, now, true);
  cache.map.set(listenerPreflightKey('rejected', messageId), now + TTL_MS);
  if ((cache.map.get(messageId) ?? 0) <= now) {
    pruneAndCap(cache.map, now, false);
    cache.map.set(messageId, now + TTL_MS);
    recordEvidenceClaim(larkAppId, cache.evidence, messageId, now);
  }
  persist(larkAppId, cache.map);
}

/**
 * Test-only：清空进程内缓存（**不删盘**），用于模拟「daemon 重启」后从盘重新载入，
 * 验证去重跨重启仍生效。
 */
export function _resetCacheForTest(): void {
  caches.clear();
}
