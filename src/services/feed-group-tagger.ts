/**
 * Session-group tagging (p2pMode='group').
 *
 * Default mode `feed-group` — the owner's personal sidebar 消息分组 (feed
 * group, ofg_xxx): per-user message grouping that works on ANY tenant, since
 * no tenant scope catalog is involved. Feishu only accepts a user_access_token
 * there, so it runs under the owner's OAuth token (utils/user-token) — a
 * one-time authorization (nudged when missing, throttled), auto-refreshed
 * afterwards.
 *
 * Opt-in mode `chat-tag` — tenant chat tags (企业自定义群标签): the tag is a
 * property of the GROUP itself, applied with the bot's own tenant token via
 * `im/v2/tags` + `im/v2/biz_entity_tag_relation`. No user OAuth involved; the
 * app needs the `im:tag:write` and `im:biz_entity_tag_relation:write` tenant
 * scopes. ⚠️ Feishu has NOT opened that capability yet — API Explorer marks
 * `im/v2/tags` "not available yet" (see #895, which demoted this mode from the
 * default for the same reason). Consequence for setup: the two names map to
 * nothing. Measured 2026-09-03 against our tenant's live catalog: 1076 entries,
 * 67 of them `im:`, not one name containing "tag" (only docs/drive 密级标签
 * matched /tag|label/). They are therefore deliberately absent from
 * setup/lark-scopes.json: an unmappable name buys nothing — setup cannot apply
 * for it either — and costs a "N scopes are not present in the Open Platform
 * catalog" warning on every setup / scope self-heal. Re-add both if Feishu
 * ships the capability. Until then the mode cannot work on any tenant whose
 * catalog lacks them, hence not the default. When a scope is missing the bot
 * DMs the owner a ready-to-click console enable link (throttled).
 *
 * Everything is best-effort and fire-and-forget: failures degrade to
 * "group created, not tagged" with a log line — never block a birth.
 *
 * 自愈：分组/标签是用户能在飞书里直接删掉的东西，一旦删了，缓存里的 id 就成了野
 * 指针（feed-group 实测回 230004 group_id Not Exists），本模块会**明确**判出这类
 * 「已不存在」错误 → 丢缓存 → 按目标名反查复用/重建 → 重试一次。见下方
 * `isFeedGroupGone` / `isChatTagGone` 与 `HealBudget`。
 */
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { getBot, getBotClient, effectiveBotDisplayName, type BotState } from '../bot-registry.js';
import { recoveryCanTalk } from '../core/recovery-talk-admission.js';
import { config } from '../config.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { resolveOwnerUserToken, resolveUserToken, generateAuthUrl, trackAuthorizationCodeRequest, FEED_GROUP_OAUTH_SCOPES } from '../utils/user-token.js';
import { larkHosts, normalizeBrand } from '../im/lark/lark-runtime-hosts.js';
import { sendUserMessage } from '../im/lark/client.js';
import { syncHostedOAuthTransport } from '../im/lark/hosted/hosted-oauth-client.js';
import {
  deliverUserAuthorizationCard,
  registerUserAuthorizationCardRecoveryHandler,
  type UserAuthorizationCardRecoveryBinding,
} from '../core/user-authorization-card.js';
import { t, localeForBot } from '../i18n/index.js';
import { logger } from '../utils/logger.js';
import { getSessionGroup, setSessionGroupFeedGroup } from './session-groups-store.js';
import {
  completePendingFeedGroupContinuation,
  feedGroupContinuation,
  listPendingFeedGroupContinuations,
  registerPendingFeedGroupContinuation,
  type FeedGroupAuthorizationContinuation,
} from './feed-group-pending.js';
import { feedItemAlreadyAbsent } from './feed-group-idempotency.js';

/** 连 bot 显示名都拿不到时的最后兜底（多 bot 下毫无区分度，仅作保底）。 */
const DEFAULT_TAG_NAME = 'Botmux群会话';
/** 飞书消息分组名的真实上限（按 Unicode 码点，中文/emoji 各算 1）。 */
export const MAX_SESSION_TAG_NAME_CODEPOINTS = 60;
/** 旧版自动名的 bot 名预算。仅用于识别已有绑定，避免升级后因算法变化自动改名。 */
const LEGACY_MAX_BOT_LABEL_CODEPOINTS = 12;
/** Re-nudge the owner about missing scope/auth at most once per this window. */
const NUDGE_INTERVAL_MS = 24 * 60 * 60 * 1000;

function truncateCodepoints(value: string, limit: number): string {
  return Array.from(value).slice(0, Math.max(0, limit)).join('');
}

/** 归一化一个用户自定义标签名：trim + 保守截断。全空白 → 空串（= 清除配置）。 */
export function clampSessionTagName(raw: string): string {
  return truncateCodepoints(raw.trim(), MAX_SESSION_TAG_NAME_CODEPOINTS);
}

/** 「<bot 名>会话」/「<bot name> chats」——默认名与建群冲突退避名共用这一套构词。
 *  为语言后缀和可选的 app 消歧后缀预留码点，保证完整名字始终不超过飞书上限。 */
function botScopedTagName(botLabel: string, locale: 'zh' | 'en', disambiguator = ''): string {
  const localeSuffix = locale === 'en' ? ' chats' : '会话';
  const suffixLength = Array.from(`${localeSuffix}${disambiguator}`).length;
  const label = truncateCodepoints(botLabel.trim(), MAX_SESSION_TAG_NAME_CODEPOINTS - suffixLength);
  return `${label}${localeSuffix}${disambiguator}`;
}

function legacyBotScopedTagName(botLabel: string, locale: 'zh' | 'en'): string {
  const label = truncateCodepoints(botLabel.trim(), LEGACY_MAX_BOT_LABEL_CODEPOINTS);
  return locale === 'en' ? `${label} chats` : `${label}会话`;
}

/**
 * 标签 / 分组名的回落链（feed-group 与 chat-tag 两种模式共用，保证默认名一致）：
 *   1. 用户在 bots.json / Dashboard 配的 `sessionGroup.tag.name`（trim 后非空）
 *   2. 「<bot 显示名>会话」——多 bot / 多设备下靠 bot 名区分
 *   3. DEFAULT_TAG_NAME——bot 显示名也拿不到时的保底
 */
export function resolveSessionTagName(input: {
  configuredName?: string;
  botDisplayName?: string;
  locale?: 'zh' | 'en';
}): string {
  const configured = clampSessionTagName(input.configuredName ?? '');
  if (configured) return configured;
  const label = input.botDisplayName?.trim();
  if (!label) return DEFAULT_TAG_NAME;
  return botScopedTagName(label, input.locale === 'en' ? 'en' : 'zh');
}

/**
 * bot 的「真名」：自定义 displayName > 飞书探测名 botName（复用 bot-registry 的
 * `effectiveBotDisplayName`，与 dashboard 展示同源）。两者都没有时返回 undefined
 * ——该 helper 的最后一档兜底是 larkAppId，拿它拼「cli_xxx会话」毫无意义。
 *
 * 取舍：只读内存注册表，同步、零 IO。`botName` 由 daemon 启动时的
 * `probeBotOpenId`（/bot/v3/info）异步回填，理论上极早期的一次建群可能还没探测到，
 * 此时默认名先落到 DEFAULT_TAG_NAME；等下一次打标（探测早已完成）由下方
 * configuredName 改名机制自动纠正成「<bot 名>会话」，不必在打标链路里等 IO。
 */
function botDisplayLabel(state: BotState): string | undefined {
  const name = effectiveBotDisplayName(state).trim();
  return name && name !== state.config.larkAppId ? name : undefined;
}

/**
 * 建群名冲突退避专用的 bot 标签：比 `botDisplayLabel` 多兜几档（bots.json 的 name、
 * cliId、appId 尾号），因为这条路径必须产出**某个**能区分本 app 的字符串，退无可退
 * 时宁可难看也不能返回空。
 */
function fallbackBotLabel(larkAppId: string): string {
  const state = getBot(larkAppId);
  const cfg = state.config;
  return (
    botDisplayLabel(state)
    || cfg.name?.trim()
    || cfg.cliId?.trim()
    || larkAppId.slice(-6)
  );
}

/**
 * 该 bot 在「没配自定义标签名」时会用的默认名。Dashboard 用它做输入框 placeholder，
 * 让用户看到留空到底等于什么名字。bot 不在本进程注册表时退回旧默认名。
 */
export function defaultSessionTagName(larkAppId: string): string {
  try {
    const state = getBot(larkAppId);
    return resolveSessionTagName({
      botDisplayName: botDisplayLabel(state),
      locale: localeForBot(larkAppId),
    });
  } catch {
    return DEFAULT_TAG_NAME;
  }
}

interface OwnerFeedGroupCache {
  /** ofg_xxx feed-group id (feed-group mode). */
  groupId?: string;
  /** The ACTUAL name groupId carries (may be the conflict-fallback name). */
  name?: string;
  /** The configured name `name` was derived from — rename detection compares
   *  against THIS, so a conflict fallback (`name·bot`) doesn't ping-pong. */
  configuredName?: string;
  /** Epoch ms of the last owner OAuth nudge (throttle). */
  lastAuthNudgeAt?: number;
  /** OAuth generation owning the nudge; prevents old completions clearing newer throttles. */
  lastAuthNudgeState?: string;
}

interface TagCache {
  /** Tenant chat-tag id (chat-tag mode). */
  chatTagId?: string;
  /** The name chatTagId was created/renamed with (rename detection). */
  chatTagName?: string;
  /** Epoch ms of the last tenant-scope nudge (chat-tag mode). */
  lastScopeNudgeAt?: number;
  /** Legacy / single-owner mirrored ofg_xxx feed-group id (feed-group mode). */
  groupId?: string;
  /** Legacy / single-owner mirrored ACTUAL name groupId carries. */
  name?: string;
  /** Legacy / single-owner mirrored configured name `name` was derived from. */
  configuredName?: string;
  /** Legacy / single-owner mirrored epoch ms of the last owner nudge. */
  lastAuthNudgeAt?: number;
  /** Legacy / single-owner mirrored OAuth generation owning the nudge. */
  lastAuthNudgeState?: string;
  /** Owner holding the legacy top-level feed-group slot. */
  groupOwnerOpenId?: string;
  /** Owner holding the legacy top-level OAuth nudge slot. */
  authNudgeOwnerOpenId?: string;
  /** Per-owner isolated feed-group cache and OAuth nudge throttle. */
  owners?: Record<string, OwnerFeedGroupCache>;
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,120}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSafeRecordKey(key: string): boolean {
  return key.length > 0 && key !== '__proto__' && key !== 'constructor' && key !== 'prototype';
}

function cachePath(appId: string): string {
  if (!SAFE_ID.test(appId)) throw new Error('invalid feed-group cache appId');
  return join(config.session.dataDir, `feed-group-cache-${appId}.json`);
}

function sanitizeOwnerEntry(raw: unknown): OwnerFeedGroupCache | null {
  if (!isPlainObject(raw)) return null;
  const entry: OwnerFeedGroupCache = {};
  if (typeof raw.groupId === 'string' && raw.groupId) entry.groupId = raw.groupId;
  if (typeof raw.name === 'string' && raw.name) entry.name = raw.name;
  if (typeof raw.configuredName === 'string' && raw.configuredName) entry.configuredName = raw.configuredName;
  if (typeof raw.lastAuthNudgeAt === 'number' && Number.isFinite(raw.lastAuthNudgeAt)) {
    entry.lastAuthNudgeAt = raw.lastAuthNudgeAt;
  }
  if (typeof raw.lastAuthNudgeState === 'string' && raw.lastAuthNudgeState) {
    entry.lastAuthNudgeState = raw.lastAuthNudgeState;
  }
  return Object.keys(entry).length > 0 ? entry : null;
}

function loadCache(appId: string): TagCache {
  const fp = cachePath(appId);
  try {
    if (!existsSync(fp)) return {};
    const parsed: unknown = JSON.parse(readFileSync(fp, 'utf-8'));
    if (!isPlainObject(parsed)) return {};
    const cache: TagCache = {};
    if (typeof parsed.chatTagId === 'string' && parsed.chatTagId) cache.chatTagId = parsed.chatTagId;
    if (typeof parsed.chatTagName === 'string' && parsed.chatTagName) cache.chatTagName = parsed.chatTagName;
    if (typeof parsed.lastScopeNudgeAt === 'number' && Number.isFinite(parsed.lastScopeNudgeAt)) {
      cache.lastScopeNudgeAt = parsed.lastScopeNudgeAt;
    }
    if (typeof parsed.groupId === 'string' && parsed.groupId) cache.groupId = parsed.groupId;
    if (typeof parsed.name === 'string' && parsed.name) cache.name = parsed.name;
    if (typeof parsed.configuredName === 'string' && parsed.configuredName) cache.configuredName = parsed.configuredName;
    if (typeof parsed.lastAuthNudgeAt === 'number' && Number.isFinite(parsed.lastAuthNudgeAt)) {
      cache.lastAuthNudgeAt = parsed.lastAuthNudgeAt;
    }
    if (typeof parsed.lastAuthNudgeState === 'string' && parsed.lastAuthNudgeState) {
      cache.lastAuthNudgeState = parsed.lastAuthNudgeState;
    }
    if (typeof parsed.groupOwnerOpenId === 'string' && isSafeRecordKey(parsed.groupOwnerOpenId)) {
      cache.groupOwnerOpenId = parsed.groupOwnerOpenId;
    }
    if (typeof parsed.authNudgeOwnerOpenId === 'string' && isSafeRecordKey(parsed.authNudgeOwnerOpenId)) {
      cache.authNudgeOwnerOpenId = parsed.authNudgeOwnerOpenId;
    }
    if (isPlainObject(parsed.owners)) {
      const owners: Record<string, OwnerFeedGroupCache> = Object.create(null);
      let count = 0;
      for (const [ownerKey, rawEntry] of Object.entries(parsed.owners)) {
        if (!isSafeRecordKey(ownerKey)) continue;
        const sanitized = sanitizeOwnerEntry(rawEntry);
        if (sanitized) {
          owners[ownerKey] = sanitized;
          count += 1;
        }
      }
      if (count > 0) cache.owners = owners;
    }
    return cache;
  } catch { /* corrupted cache → start fresh */ }
  return {};
}

function getOwnerEntry(cache: TagCache, ownerOpenId: string): OwnerFeedGroupCache | undefined {
  if (!cache.owners || !isSafeRecordKey(ownerOpenId)) return undefined;
  return Object.prototype.hasOwnProperty.call(cache.owners, ownerOpenId)
    ? cache.owners[ownerOpenId]
    : undefined;
}

function ensureOwnerEntry(cache: TagCache, ownerOpenId: string): OwnerFeedGroupCache {
  if (!cache.owners) cache.owners = Object.create(null) as Record<string, OwnerFeedGroupCache>;
  let entry = getOwnerEntry(cache, ownerOpenId);
  if (!entry) {
    entry = {};
    cache.owners[ownerOpenId] = entry;
  }
  return entry;
}

function pruneOwnerEntry(cache: TagCache, ownerOpenId: string): void {
  if (!cache.owners || !Object.prototype.hasOwnProperty.call(cache.owners, ownerOpenId)) return;
  if (Object.keys(cache.owners[ownerOpenId]!).length === 0) {
    delete cache.owners[ownerOpenId];
  }
  if (Object.keys(cache.owners).length === 0) {
    delete cache.owners;
  }
}

function otherOwnerHasField(
  cache: TagCache,
  ownerOpenId: string,
  predicate: (entry: OwnerFeedGroupCache) => boolean,
): boolean {
  if (!cache.owners) return false;
  for (const [key, entry] of Object.entries(cache.owners)) {
    if (key !== ownerOpenId && predicate(entry)) return true;
  }
  return false;
}

function readOwnerFeedGroup(
  cache: TagCache,
  ownerOpenId: string,
): Pick<OwnerFeedGroupCache, 'groupId' | 'name' | 'configuredName'> {
  const entry = getOwnerEntry(cache, ownerOpenId);
  if (entry && (entry.groupId !== undefined || entry.name !== undefined || entry.configuredName !== undefined)) {
    return {
      ...(entry.groupId !== undefined ? { groupId: entry.groupId } : {}),
      ...(entry.name !== undefined ? { name: entry.name } : {}),
      ...(entry.configuredName !== undefined ? { configuredName: entry.configuredName } : {}),
    };
  }
  if (cache.groupOwnerOpenId === ownerOpenId) return {};
  if (!cache.groupOwnerOpenId
    && !otherOwnerHasField(cache, ownerOpenId, e => e.groupId !== undefined || e.name !== undefined || e.configuredName !== undefined)
    && (cache.groupId !== undefined || cache.name !== undefined || cache.configuredName !== undefined)) {
    return {
      ...(cache.groupId !== undefined ? { groupId: cache.groupId } : {}),
      ...(cache.name !== undefined ? { name: cache.name } : {}),
      ...(cache.configuredName !== undefined ? { configuredName: cache.configuredName } : {}),
    };
  }
  return {};
}

function writeOwnerFeedGroup(
  cache: TagCache,
  ownerOpenId: string,
  fields: { groupId: string; name: string; configuredName: string },
): void {
  if (!isSafeRecordKey(ownerOpenId)) return;
  const entry = ensureOwnerEntry(cache, ownerOpenId);
  entry.groupId = fields.groupId;
  entry.name = fields.name;
  entry.configuredName = fields.configuredName;
  if (!cache.groupOwnerOpenId || cache.groupOwnerOpenId === ownerOpenId) {
    cache.groupOwnerOpenId = ownerOpenId;
    cache.groupId = fields.groupId;
    cache.name = fields.name;
    cache.configuredName = fields.configuredName;
  }
}

function readOwnerAuthNudge(
  cache: TagCache,
  ownerOpenId: string,
): Pick<OwnerFeedGroupCache, 'lastAuthNudgeAt' | 'lastAuthNudgeState'> {
  const entry = getOwnerEntry(cache, ownerOpenId);
  if (entry && entry.lastAuthNudgeAt !== undefined) {
    return {
      lastAuthNudgeAt: entry.lastAuthNudgeAt,
      ...(entry.lastAuthNudgeState !== undefined ? { lastAuthNudgeState: entry.lastAuthNudgeState } : {}),
    };
  }
  if (cache.authNudgeOwnerOpenId === ownerOpenId) return {};
  if (!cache.authNudgeOwnerOpenId
    && !otherOwnerHasField(cache, ownerOpenId, e => e.lastAuthNudgeAt !== undefined)
    && cache.lastAuthNudgeAt !== undefined) {
    return {
      lastAuthNudgeAt: cache.lastAuthNudgeAt,
      ...(cache.lastAuthNudgeState !== undefined ? { lastAuthNudgeState: cache.lastAuthNudgeState } : {}),
    };
  }
  return {};
}

/** 默认名算法放宽只影响新标签。已有绑定若仍是旧版 12 码点自动名，继续以旧名作为
 *  目标名；否则每次打标都会仅因升级而 PUT/PATCH 改名。显式配置名与旧通用兜底的
 *  既有迁移行为不受影响。 */
function preserveLegacyBoundDefaultName(input: {
  larkAppId: string;
  mode: 'chat-tag' | 'feed-group';
  ownerOpenId?: string;
  configuredName?: string;
  botDisplayName?: string;
  locale: 'zh' | 'en';
  resolvedName: string;
}): string {
  if (clampSessionTagName(input.configuredName ?? '')) return input.resolvedName;
  const cache = loadCache(input.larkAppId);
  const feed = input.mode === 'feed-group' && input.ownerOpenId
    ? readOwnerFeedGroup(cache, input.ownerOpenId)
    : {};
  const label = input.botDisplayName?.trim();
  if (!label) {
    // 显示名暂缺（启动极早期探测尚未回填，或探测长期失败）时算不出新默认名。
    // 已有绑定必须沿用缓存里的当前目标名，而不是退化成通用名「Botmux群会话」
    // 去 PUT/PATCH 一个健康的旧自动名绑定——否则升级会先改名一次，等探测名回来
    // 再改第二次。返回值与下方 ensureFeedGroup / tagViaChatTag 的改名判据
    // （feed: configuredName ?? name；chat-tag: chatTagName）一致即零写入。
    // 全新分组（缓存里还没有 id）没有可沿用的名字，仍用 resolvedName 兜底创建；
    // 等显示名可用后的下一次打标，再走下面的正常收敛/迁移逻辑。
    if (input.mode === 'feed-group' && feed.groupId) {
      return feed.configuredName ?? feed.name ?? input.resolvedName;
    }
    if (input.mode === 'chat-tag' && cache.chatTagId) {
      return cache.chatTagName ?? input.resolvedName;
    }
    return input.resolvedName;
  }
  const legacyName = legacyBotScopedTagName(label, input.locale);
  if (input.mode === 'feed-group' && feed.groupId
    && (feed.configuredName ?? feed.name) === legacyName) {
    // An external/previous rename may already have reached the new target. Only
    // align configuredName in that case; never rename the group back to legacy.
    return feed.name === input.resolvedName ? input.resolvedName : legacyName;
  }
  if (input.mode === 'chat-tag' && cache.chatTagId && cache.chatTagName === legacyName) return legacyName;
  return input.resolvedName;
}

function mutateCache<T>(appId: string, mutator: (cache: TagCache) => { changed: boolean; value: T }): T {
  const fp = cachePath(appId);
  mkdirSync(dirname(fp), { recursive: true });
  return withFileLockSync(fp, () => {
    const cache = loadCache(appId);
    const { changed, value } = mutator(cache);
    if (changed) {
      try {
        atomicWriteFileSync(fp, JSON.stringify(cache, null, 2), {
          mode: 0o600,
          durable: true,
          followTargetSymlink: false,
        });
      } catch (err) {
        logger.warn(`[session-tag] cache persist failed: ${err}`);
      }
    }
    return value;
  });
}

function peekScopeNudgeThrottled(appId: string): boolean {
  const cache = loadCache(appId);
  return !!cache.lastScopeNudgeAt && Date.now() - cache.lastScopeNudgeAt < NUDGE_INTERVAL_MS;
}

function markScopeNudgeThrottled(appId: string): void {
  mutateCache(appId, cache => {
    cache.lastScopeNudgeAt = Date.now();
    return { changed: true, value: undefined };
  });
}

/** Peek the per-owner throttle window without consuming it; paired with {@link markNudgeThrottled}. */
function peekNudgeThrottled(appId: string, ownerOpenId: string): boolean {
  const nudge = readOwnerAuthNudge(loadCache(appId), ownerOpenId);
  return !!nudge.lastAuthNudgeAt && Date.now() - nudge.lastAuthNudgeAt < NUDGE_INTERVAL_MS;
}

/** Consume one per-owner nudge window only once a grant/card issuance actually succeeded. */
function markNudgeThrottled(appId: string, ownerOpenId: string, state?: string): void {
  if (!isSafeRecordKey(ownerOpenId)) return;
  mutateCache(appId, cache => {
    const now = Date.now();
    const entry = ensureOwnerEntry(cache, ownerOpenId);
    entry.lastAuthNudgeAt = now;
    if (state) entry.lastAuthNudgeState = state;
    else delete entry.lastAuthNudgeState;
    if (!cache.authNudgeOwnerOpenId || cache.authNudgeOwnerOpenId === ownerOpenId) {
      cache.authNudgeOwnerOpenId = ownerOpenId;
      cache.lastAuthNudgeAt = now;
      if (state) cache.lastAuthNudgeState = state;
      else delete cache.lastAuthNudgeState;
    }
    return { changed: true, value: undefined };
  });
}

// ─── 自愈：分组 / 标签「已不存在」的判定与缓存丢弃（两种模式共用） ──────────────
//
// 线上真实故障：用户在飞书侧边栏手动删掉了「Botmux群会话」分组，缓存里的 ofg_xxx
// 变成野指针，之后每次打标都被飞书判 230004（group_id Not Exists）——而这里既不清
// 缓存也不重建，于是永久失败。下面这套判定 + forgetXxx 就是给两种模式加自愈用的。

/** feed group 被删后飞书对旧 groupId 的专用错误码（msg: "group_id Not Exists"）。 */
const FEED_GROUP_NOT_EXISTS_CODE = 230004;

/** 飞书的通用「参数错误」码：细节只在 error.message 里，必须配文案才能判。 */
const PARAM_INVALID_CODE = 230001;

/**
 * 授权 / 权限类错误码：**永远**不能被判成「目标不存在」。一次 token 过期或 scope
 * 掉了就清缓存，会把好端端的分组/标签变成没人认领的孤儿（用户侧能看到，程序侧
 * 再也不会往里加会话）。与 callFeedGroupApi 的 authProblem 判定同源。
 */
const AUTH_ERROR_CODES = [99991672, 99991679, 20027, 20005];

/**
 * 「目标实体已不存在」的错误文案特征。飞书把可操作的细节放在 msg / error.message
 * 里（feed-group 实测就是「group_id Not Exists」），所以错误码之外再按文案兜一层。
 * `not` / `no such` / `不存在` 这类**否定前缀是关键**：建群撞名的
 * 「name already exists」绝不能命中，否则退避逻辑会被自愈抢走。
 */
const MISSING_ENTITY_MSG = /\bnot\s*exist(?:s|ed)?\b|\bnot\s*found\b|\bno\s+such\b|不存在|已删除|已解散/i;

/**
 * feed-group：这次失败是不是「分组已经不在了」。判定刻意收紧到**明确**的信号：
 *   - code 230004——飞书对 feed group 的 group_id Not Exists 专用码；
 *   - 或 code 230001（通用参数错误）且 message 明确说了「不存在」。
 * 网络异常（连 code 都没有）、限流、鉴权失败一律 false，绝不清缓存。
 */
function isFeedGroupGone(r: LarkApiResult): boolean {
  if (r.ok || r.authProblem) return false;
  if (r.code === FEED_GROUP_NOT_EXISTS_CODE) return true;
  return r.code === PARAM_INVALID_CODE && MISSING_ENTITY_MSG.test(String(r.msg ?? ''));
}

/**
 * chat-tag：这次失败是不是「标签已经不在了」（管理员或别的应用把标签删了）。
 *
 * 飞书没有公开 im/v2/tags 的错误码表，也拿不到稳定的「标签不存在」专用码样本，
 * 所以判定是「错误码明确 **或** 文案明确」二选一：
 *   - code 230004——与 feed-group 同属 IM 的 23xxxx 段，飞书对「实体 id 不存在」
 *     复用同一个码的可能性很高，命中就直接认；
 *   - 否则要求文案**同时**点名 tag/标签 与 不存在/not found，避免把「参数非法」
 *     这类含糊失败当成分组被删。
 * 两条都要求「明确点名」——宁可漏判（退化成今天的失败路径，行为不变）也不能误判。
 * 网络异常（没有 code）、缺 scope（missingScope）、鉴权码一律不算。
 */
function isChatTagGone(r: TenantApiResult): boolean {
  if (r.ok || r.missingScope) return false;
  if (typeof r.code !== 'number' || AUTH_ERROR_CODES.includes(r.code)) return false;
  if (r.code === FEED_GROUP_NOT_EXISTS_CODE) return true;
  const msg = String(r.msg ?? '');
  return MISSING_ENTITY_MSG.test(msg) && /tag|标签/i.test(msg);
}

/**
 * 一次 tagSessionGroup 调用内的自愈额度。改名撞删与打标撞删**共用**同一份额度，
 * 保证「丢缓存 → 反查/重建 → 重试」在一次调用里最多跑一遍：自愈完仍报不存在
 * （理论不可能）就走原失败路径记日志，不无限循环。
 */
interface HealBudget { left: number }

function spendHeal(budget: HealBudget): boolean {
  if (budget.left <= 0) return false;
  budget.left -= 1;
  return true;
}

/** 丢弃指定 owner 缓存里的 feed-group 身份；保留节流状态与其他 owner 缓存。 */
function forgetFeedGroup(appId: string, ownerOpenId: string, expectedGroupId?: string): void {
  mutateCache(appId, cache => {
    const current = readOwnerFeedGroup(cache, ownerOpenId);
    if (expectedGroupId && current.groupId && current.groupId !== expectedGroupId) {
      return { changed: false, value: undefined };
    }
    let changed = false;
    const entry = getOwnerEntry(cache, ownerOpenId);
    if (entry && (entry.groupId !== undefined || entry.name !== undefined || entry.configuredName !== undefined)) {
      delete entry.groupId;
      delete entry.name;
      delete entry.configuredName;
      pruneOwnerEntry(cache, ownerOpenId);
      changed = true;
    }
    if ((!cache.groupOwnerOpenId || cache.groupOwnerOpenId === ownerOpenId)
      && (cache.groupId !== undefined || cache.name !== undefined || cache.configuredName !== undefined || cache.groupOwnerOpenId !== undefined)) {
      if (!expectedGroupId || !cache.groupId || cache.groupId === expectedGroupId) {
        delete cache.groupId;
        delete cache.name;
        delete cache.configuredName;
        delete cache.groupOwnerOpenId;
        changed = true;
      }
    }
    return { changed, value: undefined };
  });
}

/** 丢弃缓存里的 chat-tag 身份；同样保留节流与 feed-group 缓存。 */
function forgetChatTag(appId: string, expectedTagId?: string): void {
  mutateCache(appId, cache => {
    if (expectedTagId && cache.chatTagId && cache.chatTagId !== expectedTagId) {
      return { changed: false, value: undefined };
    }
    if (cache.chatTagId === undefined && cache.chatTagName === undefined) {
      return { changed: false, value: undefined };
    }
    delete cache.chatTagId;
    delete cache.chatTagName;
    return { changed: true, value: undefined };
  });
}

/** Per-resource single-flight serializer for feed-group / chat-tag ensure & rename. */
const inFlightGroupOps = new Map<string, Promise<unknown>>();

function serializeGroupOp<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = inFlightGroupOps.get(key) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  const settled = run.then(() => undefined, () => undefined);
  inFlightGroupOps.set(key, settled);
  void settled.finally(() => {
    if (inFlightGroupOps.get(key) === settled) inFlightGroupOps.delete(key);
  });
  return run;
}

// ─── chat-tag mode (tenant token via the bot's SDK client) ───────────────────

interface TenantApiResult {
  ok: boolean;
  code?: number;
  msg?: string;
  data?: any;
  /** The scope named in a 99991672 access-denied error, if any. */
  missingScope?: string;
}

function parseTenantError(body: any, fallbackMsg: string): TenantApiResult {
  const code = typeof body?.code === 'number' ? body.code : undefined;
  const detail = typeof body?.error?.message === 'string' ? body.error.message : '';
  const msg = [body?.msg ?? fallbackMsg, detail].filter(Boolean).join(' | ');
  const missingScope = code === 99991672
    ? /\[([a-z0-9_:.]+)\]/i.exec(String(msg))?.[1]
    : undefined;
  return { ok: false, code, msg, missingScope };
}

async function tenantApi(
  larkAppId: string,
  method: 'POST' | 'PATCH',
  url: string,
  data: unknown,
): Promise<TenantApiResult> {
  try {
    const client = getBotClient(larkAppId);
    const res: any = await (client as any).request({ method, url, data });
    const code = typeof res?.code === 'number' ? res.code : 0;
    if (code === 0) return { ok: true, code, data: res?.data };
    return parseTenantError(res, '');
  } catch (err: any) {
    // SDK throws on non-2xx; the Lark error body rides on err.response.data.
    const body = err?.response?.data;
    return parseTenantError(body, err?.message ?? String(err));
  }
}

/** Console one-click enable link for a missing tenant scope (the same URL
 *  Feishu embeds in its 99991672 error message). `consoleHost` must be the
 * 恒官方控制台域（LarkHosts.console），不能用可被自定义网关覆盖的 .openApi：
 * 自定义 OpenAPI 基址是 API/WS 网关，通常不提供 /app/<id>/auth 控制台页面。 */
function scopeEnableLink(consoleHost: string, appId: string, scope: string): string {
  return `${consoleHost.replace(/\/$/, '')}/app/${appId}/auth?q=${encodeURIComponent(scope)}&op_from=openapi&token_type=tenant`;
}

const inFlightScopeNudges = new Map<string, Promise<void>>();

export async function maybeNudgeScope(larkAppId: string, ownerOpenId: string, scope: string): Promise<void> {
  if (peekScopeNudgeThrottled(larkAppId)) return;
  const existing = inFlightScopeNudges.get(larkAppId);
  if (existing) return existing;
  const pending = (async () => {
    if (peekScopeNudgeThrottled(larkAppId)) return;
    try {
      const cfg = getBot(larkAppId).config;
      const hosts = larkHosts(normalizeBrand(cfg.brand), cfg.openApiBaseUrl);
      const loc = localeForBot(larkAppId);
      await sendUserMessage(
        larkAppId,
        ownerOpenId,
        t('sg.tag_scope_nudge', { scope, url: scopeEnableLink(hosts.console, cfg.larkAppId, scope) }, loc),
        'text',
      );
      markScopeNudgeThrottled(larkAppId);
      logger.info(`[session-tag] sent scope nudge (${scope}) to owner ${ownerOpenId.substring(0, 12)}`);
    } catch (err) {
      logger.warn(`[session-tag] scope nudge failed: ${err}`);
    }
  })();
  inFlightScopeNudges.set(larkAppId, pending);
  try { await pending; }
  finally { if (inFlightScopeNudges.get(larkAppId) === pending) inFlightScopeNudges.delete(larkAppId); }
}

/**
 * Ensure the tenant chat tag exists (create / rename), returning its id.
 *
 * 自愈点：改名（PATCH）撞上「标签已被删」时不再卡死在改名这一步——丢掉野指针后
 * 重走新建路径（新建撞名会由飞书回 create_tag_fail_reason.duplicate_id，等价于
 * feed-group 那侧的「按名反查复用」），本次打标继续。
 */
async function ensureChatTagUnlocked(
  larkAppId: string,
  name: string,
  ownerOpenId: string,
  budget: HealBudget,
): Promise<string | null> {
  const initial = loadCache(larkAppId);
  if (initial.chatTagId && initial.chatTagName === name) return initial.chatTagId;

  if (initial.chatTagId && initial.chatTagName !== name) {
    const staleTagId = initial.chatTagId;
    const staleTagName = initial.chatTagName;
    const patched = await tenantApi(larkAppId, 'PATCH',
      `/open-apis/im/v2/tags/${encodeURIComponent(staleTagId)}`,
      { patch_tag: { name } });
    if (patched.ok || patched.data?.patch_tag_fail_reason?.duplicate_id) {
      const resolvedId = patched.data?.patch_tag_fail_reason?.duplicate_id ?? staleTagId;
      mutateCache(larkAppId, cache => {
        cache.chatTagId = resolvedId;
        cache.chatTagName = name;
        return { changed: true, value: undefined };
      });
      return resolvedId;
    }
    if (isChatTagGone(patched) && spendHeal(budget)) {
      logger.info(
        `[session-tag] chat tag "${staleTagName}" (${staleTagId}) no longer exists `
        + `(code=${patched.code}); dropped cache, recreating as "${name}"`,
      );
      forgetChatTag(larkAppId, staleTagId);
      // 缓存已空 → 这次递归只会走下面的新建/复用分支，不会再回到改名。
      const rebuilt = await ensureChatTagUnlocked(larkAppId, name, ownerOpenId, budget);
      if (rebuilt) logger.info(`[session-tag] chat tag rebuilt/reused "${name}" (${rebuilt})`);
      return rebuilt;
    }
    logger.warn(`[session-tag] tag rename failed (keeping old name): code=${patched.code} ${patched.msg}`);
    return staleTagId; // stale name still tags correctly
  }

  const created = await tenantApi(larkAppId, 'POST', '/open-apis/im/v2/tags', {
    create_tag: { tag_type: 'tenant', name },
  });
  // duplicate_id = 同名标签已存在 → 直接复用它（chat-tag 侧的「反查复用」由飞书代劳）。
  const id = created.data?.id ?? created.data?.create_tag_fail_reason?.duplicate_id;
  if (id) {
    mutateCache(larkAppId, cache => {
      cache.chatTagId = id;
      cache.chatTagName = name;
      return { changed: true, value: undefined };
    });
    logger.info(`[session-tag] chat tag "${name}" → ${id}`);
    return id;
  }
  logger.warn(`[session-tag] create tag "${name}" failed: code=${created.code} ${created.msg}`);
  if (created.missingScope) void maybeNudgeScope(larkAppId, ownerOpenId, created.missingScope);
  return null;
}

function ensureChatTag(
  larkAppId: string,
  name: string,
  ownerOpenId: string,
  budget: HealBudget,
): Promise<string | null> {
  return serializeGroupOp(`chat-tag:${larkAppId}`, () => ensureChatTagUnlocked(larkAppId, name, ownerOpenId, budget));
}

/** 把一个会话群挂到 chat tag 上。 */
function bindChatTag(larkAppId: string, chatId: string, tagId: string): Promise<TenantApiResult> {
  return tenantApi(larkAppId, 'POST', '/open-apis/im/v2/biz_entity_tag_relation', {
    tag_biz_type: 'chat',
    biz_entity_id: chatId,
    tag_ids: [tagId],
  });
}

async function tagViaChatTag(larkAppId: string, chatId: string, ownerOpenId: string, name: string): Promise<void> {
  const budget: HealBudget = { left: 1 };
  let tagId = await ensureChatTag(larkAppId, name, ownerOpenId, budget);
  if (!tagId) return;

  let bound = await bindChatTag(larkAppId, chatId, tagId);
  if (isChatTagGone(bound) && spendHeal(budget)) {
    // 标签被删 → 缓存里的 tagId 成了野指针：丢缓存 → 重建/复用同名标签 → 只重试一次。
    logger.info(
      `[session-tag] chat tag "${name}" (${tagId}) no longer exists (code=${bound.code}); `
      + 'dropped cache and rebuilding by name',
    );
    forgetChatTag(larkAppId, tagId);
    const rebuilt = await ensureChatTag(larkAppId, name, ownerOpenId, budget);
    if (!rebuilt) return;
    tagId = rebuilt;
    logger.info(`[session-tag] chat tag rebuilt/reused "${name}" (${tagId}); retrying bind`);
    bound = await bindChatTag(larkAppId, chatId, tagId);
  }
  if (!bound.ok) {
    logger.warn(`[session-tag] bind ${chatId.substring(0, 12)} failed: code=${bound.code} ${bound.msg}`);
    if (bound.missingScope) void maybeNudgeScope(larkAppId, ownerOpenId, bound.missingScope);
    return;
  }
  logger.info(`[session-tag] tagged ${chatId.substring(0, 12)} with chat tag "${name}" (${tagId})`);
}

// ─── feed-group mode (owner user token) — opt-in ─────────────────────────────

interface LarkApiResult {
  ok: boolean;
  code?: number;
  msg?: string;
  data?: any;
  authProblem?: boolean;
}

function normalizeBaseHost(brandHost: string): string {
  return brandHost.replace(/\/+$/, '');
}

async function callFeedGroupApi(
  brandHost: string,
  userToken: string,
  method: 'POST' | 'PUT',
  path: string,
  body: unknown,
  signal: AbortSignal = AbortSignal.timeout(10_000),
): Promise<LarkApiResult> {
  try {
    const res = await fetch(`${normalizeBaseHost(brandHost)}${path}`, {
      method,
      signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userToken}`,
      },
      body: JSON.stringify(body),
    });
    const json: any = await res.json().catch(() => ({}));
    const code = typeof json.code === 'number' ? json.code : res.status;
    if (res.ok && code === 0) return { ok: true, code, data: json.data };
    const authProblem = AUTH_ERROR_CODES.includes(code) || res.status === 401 || res.status === 403;
    // Feishu puts the actionable detail in error.message (e.g. 230001 is just
    // "param is invalid" while error.message says "name already exists") —
    // merge both so callers can branch on the real reason.
    const detail = typeof json.error?.message === 'string' ? json.error.message : '';
    const msg = [json.msg ?? res.statusText, detail].filter(Boolean).join(' | ');
    return { ok: false, code, msg, authProblem };
  } catch (err: any) {
    return { ok: false, msg: err?.message ?? String(err) };
  }
}

const FEED_GROUP_CARD_RECOVERY_KIND = 'feed-group-v1';

/** Recovery follows the same live talk admission as the session-group owner. */
function feedGroupAuthorizationStillCurrent(larkAppId: string, ownerOpenId: string, chatId: string): boolean {
  try {
    const cfg = getBot(larkAppId).config;
    if (resolveTagMode(cfg.sessionGroup?.tag) !== 'feed-group') return false;
    // Session-group provenance maps chat/global grants back to their source DM.
    // Supplying p2p also preserves the private-intake p2pOpen leg for legacy
    // entries without provenance; canTalk still applies blocked users and every
    // current grant/expiry check instead of equating talk with operator rights.
    return recoveryCanTalk(larkAppId, chatId, ownerOpenId, undefined, undefined, 'p2p');
  } catch { return false; }
}

function issueFeedGroupAuthorization(
  larkAppId: string,
  ownerOpenId: string,
  continuation: FeedGroupAuthorizationContinuation,
) {
  const { chatId } = continuation;
  if (!feedGroupAuthorizationStillCurrent(larkAppId, ownerOpenId, chatId)) throw new Error('feed_group_owner_changed');
  const cfg = getBot(larkAppId).config;
  syncHostedOAuthTransport(cfg);
  const { authUrl, state } = generateAuthUrl(
    cfg.larkAppId,
    cfg.larkAppSecret,
    normalizeBrand(cfg.brand),
    FEED_GROUP_OAUTH_SCOPES,
    ownerOpenId,
    cfg.openApiBaseUrl,
    cfg.clientAssertion,
  );
  return trackAuthorizationCodeRequest({
    appId: cfg.larkAppId,
    appSecret: cfg.larkAppSecret,
    brand: normalizeBrand(cfg.brand),
    openId: ownerOpenId,
    state,
    authUrl,
    isCurrent: () => feedGroupAuthorizationStillCurrent(larkAppId, ownerOpenId, chatId),
    ...(cfg.openApiBaseUrl ? { openApiBaseUrl: cfg.openApiBaseUrl } : {}),
    ...(cfg.clientAssertion ? { clientAssertion: cfg.clientAssertion } : {}),
  });
}

function clearAuthNudgeThrottle(binding: UserAuthorizationCardRecoveryBinding): void {
  mutateCache(binding.appId, cache => {
    const nudge = readOwnerAuthNudge(cache, binding.openId);
    if (nudge.lastAuthNudgeAt === undefined) return { changed: false, value: undefined };
    // State is a generation identity, unlike millisecond timestamps. A retry may
    // clear only its own card's throttle, even if a newer card was issued in the
    // same millisecond. Legacy caches without state retain the timestamp fallback.
    if (nudge.lastAuthNudgeState) {
      if (nudge.lastAuthNudgeState !== binding.state) return { changed: false, value: undefined };
    } else if (nudge.lastAuthNudgeAt > binding.updatedAt) {
      return { changed: false, value: undefined };
    }
    let changed = false;
    const entry = getOwnerEntry(cache, binding.openId);
    if (entry && (entry.lastAuthNudgeAt !== undefined || entry.lastAuthNudgeState !== undefined)) {
      delete entry.lastAuthNudgeAt;
      delete entry.lastAuthNudgeState;
      pruneOwnerEntry(cache, binding.openId);
      changed = true;
    }
    if ((!cache.authNudgeOwnerOpenId || cache.authNudgeOwnerOpenId === binding.openId)
      && (cache.lastAuthNudgeAt !== undefined || cache.lastAuthNudgeState !== undefined || cache.authNudgeOwnerOpenId !== undefined)) {
      delete cache.lastAuthNudgeAt;
      delete cache.lastAuthNudgeState;
      delete cache.authNudgeOwnerOpenId;
      changed = true;
    }
    return { changed, value: undefined };
  });
}

registerUserAuthorizationCardRecoveryHandler(FEED_GROUP_CARD_RECOVERY_KIND, {
  isCurrent: binding => {
    const continuation = feedGroupContinuation(binding.recovery.payload);
    return !!continuation && feedGroupAuthorizationStillCurrent(binding.appId, binding.openId, continuation.chatId);
  },
  resume: binding => {
    const continuation = feedGroupContinuation(binding.recovery.payload);
    if (!continuation
      || !feedGroupAuthorizationStillCurrent(binding.appId, binding.openId, continuation.chatId)) throw new Error('feed_group_owner_changed');
    const cfg = getBot(binding.appId).config;
    syncHostedOAuthTransport(cfg);
    return trackAuthorizationCodeRequest({
      appId: cfg.larkAppId, appSecret: cfg.larkAppSecret, brand: normalizeBrand(cfg.brand),
      openId: binding.openId, state: binding.state, authUrl: binding.authUrl,
      scopes: binding.scopes, expiresAt: binding.expiresAt,
      isCurrent: () => feedGroupAuthorizationStillCurrent(binding.appId, binding.openId, continuation.chatId),
      ...(cfg.openApiBaseUrl ? { openApiBaseUrl: cfg.openApiBaseUrl } : {}),
      ...(cfg.clientAssertion ? { clientAssertion: cfg.clientAssertion } : {}),
    });
  },
  restart: async binding => {
    const continuation = feedGroupContinuation(binding.recovery.payload);
    if (!continuation) throw new Error('invalid_feed_group_continuation');
    return issueFeedGroupAuthorization(binding.appId, binding.openId, continuation);
  },
  completed: async (binding: UserAuthorizationCardRecoveryBinding) => {
    if (!feedGroupContinuation(binding.recovery.payload)) return false;
    clearAuthNudgeThrottle(binding);
    const pending = listPendingFeedGroupContinuations(binding.appId, binding.openId);
    if (pending.length === 0) return true;
    const cfg = getBot(binding.appId).config;
    const token = await resolveOwnerUserToken(
      cfg.larkAppId, cfg.larkAppSecret, normalizeBrand(cfg.brand), binding.openId, cfg.openApiBaseUrl,
    );
    if (!token) return 'auth_required';
    let allSucceeded = true;
    for (const continuation of pending) {
      if (!feedGroupAuthorizationStillCurrent(binding.appId, binding.openId, continuation.chatId)) {
        // Permanently revoked/stale continuation: drop it so it cannot poison-pill
        // healthy chats queued behind it.
        completePendingFeedGroupContinuation(binding.appId, binding.openId, continuation);
        continue;
      }
      const options = { suppressAuthNudge: true } as const;
      if (continuation.operation === 'close') {
        const result = await tagClosedSessionGroupDetailed(binding.appId, continuation.chatId, continuation.sessionId, options);
        if (result.authRequired) return 'auth_required';
        if (result.status === 'failed') {
          allSucceeded = false;
          continue;
        }
      } else {
        const outcome = await tagSessionGroupDetailed(binding.appId, continuation.chatId, binding.openId, options);
        if (outcome === 'auth_required') return 'auth_required';
        if (outcome !== 'ok') {
          allSucceeded = false;
          continue;
        }
      }
      completePendingFeedGroupContinuation(binding.appId, binding.openId, continuation);
    }
    return allSucceeded && listPendingFeedGroupContinuations(binding.appId, binding.openId).length === 0;
  },
});

const inFlightAuthNudges = new Map<string, Promise<void>>();

async function maybeNudgeOwnerForAuth(
  larkAppId: string,
  ownerOpenId: string,
  reason: string,
  continuation: FeedGroupAuthorizationContinuation,
): Promise<void> {
  try {
    registerPendingFeedGroupContinuation(larkAppId, ownerOpenId, continuation);
  } catch (err) {
    logger.warn(`[session-tag] pending continuation persist failed: ${err}`);
    return;
  }
  const lockKey = JSON.stringify([larkAppId, ownerOpenId]);
  const existing = inFlightAuthNudges.get(lockKey);
  if (existing) return existing;
  const pending = (async () => {
    try {
      if (peekNudgeThrottled(larkAppId, ownerOpenId)) return;
      const cfg = getBot(larkAppId).config;
      const loc = localeForBot(larkAppId);
      // Issuance re-validates live owner/policy and can throw for a removed user;
      // consume the per-owner throttle only after card delivery actually succeeds.
      const authorization = issueFeedGroupAuthorization(larkAppId, ownerOpenId, continuation);
      const result = await deliverUserAuthorizationCard({
        appId: cfg.larkAppId,
        botName: effectiveBotDisplayName(getBot(larkAppId)),
        openId: ownerOpenId,
        locale: loc,
        notice: t('sg.tag_auth_notice', { reason }, loc),
        privateChat: true,
        authorization,
        // This path is already the owner's DM. A second public/private hint would
        // be noise; deliverUserAuthorizationCard still retries the SAME card by DM.
        replyText: async () => undefined,
        replyCard: card => sendUserMessage(larkAppId, ownerOpenId, card, 'interactive'),
        isCurrent: () => feedGroupAuthorizationStillCurrent(larkAppId, ownerOpenId, continuation.chatId),
        recovery: { kind: FEED_GROUP_CARD_RECOVERY_KIND, payload: { ...continuation } },
      });
      if (result.delivery === 'inline' || result.delivery === 'dm') {
        markNudgeThrottled(larkAppId, ownerOpenId, authorization.state);
        logger.info(`[session-tag] sent interactive auth nudge to owner ${ownerOpenId.substring(0, 12)} (${reason})`);
      } else {
        logger.warn(`[session-tag] interactive auth nudge was not delivered (${result.delivery})`);
      }
    } catch (err) {
      logger.warn(`[session-tag] auth nudge failed: ${err}`);
    }
  })();
  inFlightAuthNudges.set(lockKey, pending);
  try { await pending; }
  finally { if (inFlightAuthNudges.get(lockKey) === pending) inFlightAuthNudges.delete(lockKey); }
}

class FeedGroupLookupError extends Error {
  readonly code?: number;
  readonly authProblem: boolean;
  constructor(message: string, opts: { code?: number; authProblem: boolean }) {
    super(message);
    this.name = 'FeedGroupLookupError';
    this.code = opts.code;
    this.authProblem = opts.authProblem;
  }
}

/** Find an existing feed group by exact name (paged; capped at 3 pages).
 *  Reuse-before-create keeps multi-bot / reinstall setups from spawning
 *  duplicate same-name sidebar groups — feed groups have no server-side
 *  name-dedup of their own. */
async function findFeedGroupByName(brandHost: string, userToken: string, name: string, signal: AbortSignal = AbortSignal.timeout(10_000), strict = false): Promise<string | null> {
  const baseHost = normalizeBaseHost(brandHost);
  let pageToken = '';
  const seenPageTokens = new Set<string>(['']);
  for (let page = 0; page < 3; page++) {
    try {
      // Feishu requires page_token even for the first page; omission returns 9499.
      const qs = new URLSearchParams({ page_size: '50', page_token: pageToken });
      const res = await fetch(`${baseHost}/open-apis/im/v1/groups?${qs}`, {
        signal,
        headers: { Authorization: `Bearer ${userToken}` },
      });
      const json: any = await res.json().catch(() => ({}));
      if (!res.ok || json.code !== 0 || (strict && !Array.isArray(json.data?.groups))) {
        if (strict) {
          // Keep diagnostic fields only, never request headers or token-bearing URLs.
          const code = typeof json.code === 'number' ? json.code : res.status;
          const authProblem = AUTH_ERROR_CODES.includes(code) || res.status === 401 || res.status === 403;
          const message = typeof json.msg === 'string' && json.msg
            ? json.msg.replace(/[\r\n]/g, ' ').slice(0, 500) : 'invalid response';
          const logId = typeof json.error?.log_id === 'string'
            ? json.error.log_id.replace(/[\r\n]/g, ' ').slice(0, 128) : 'unknown';
          throw new FeedGroupLookupError(
            `feed group lookup failed: status=${res.status} code=${json.code} msg=${message} log_id=${logId}`,
            { code, authProblem },
          );
        }
        return null;
      }
      const hit = (json.data?.groups ?? []).find((g: any) => g?.name === name && g?.group_id);
      if (hit) return hit.group_id as string;
      if (!json.data?.has_more) return null;
      const nextToken = typeof json.data?.page_token === 'string' ? json.data.page_token : '';
      if (!nextToken || seenPageTokens.has(nextToken)) return null;
      seenPageTokens.add(nextToken);
      pageToken = nextToken;
    } catch (err) {
      if (strict) throw err;
      return null;
    }
  }
  if (strict) throw new FeedGroupLookupError('feed group lookup exceeded page limit', { authProblem: false });
  return null;
}

interface FeedGroupTagOptions {
  /** Automatic completion must never recursively mint another authorization card. */
  suppressAuthNudge?: boolean;
}

/** 一次 feed-group 打标链路里到处要传的东西，打包成一个 ctx 免得参数列表爆炸。 */
interface FeedGroupCtx {
  larkAppId: string;
  chatId: string;
  ownerOpenId: string;
  suppressAuthNudge: boolean;
  /** 品牌对应的 open-apis host。 */
  host: string;
  userToken: string;
  /** 本次打标的目标名（配置名 → 「<bot 显示名>会话」→ 旧默认名 的结果）。 */
  name: string;
  budget: HealBudget;
  /** Set when an underlying API call failed due to missing/expired user authorization. */
  authRequired?: boolean;
}

/** 落地的分组：id + 它**实际**叫什么名字（可能是冲突退避名）。 */
interface ResolvedFeedGroup { groupId: string; actualName: string }

/**
 * 建一个新的 feed group，并处理两种「名字被占」的情况：
 *   1. 前面反查没找到、创建却报 230001 already exists（分页没翻到 / 刚建完还没进
 *      列表 / 两个进程并发建群）→ **再反查一次按名复用**，别急着退避出一个重名组；
 *   2. 确实被别的应用占着 → 退避到「<bot 名>会话」/ 带 app 尾号的候选名。
 */
async function createOrReuseFeedGroup(ctx: FeedGroupCtx): Promise<ResolvedFeedGroup | null> {
  const { larkAppId, ownerOpenId, host, userToken, name } = ctx;
  const cfg = getBot(larkAppId).config;

  const createGroup = (groupName: string) => callFeedGroupApi(host, userToken, 'POST', '/open-apis/im/v1/groups', {
    feed_group_creator: { type: 'normal', name: groupName },
  });
  const isNameTaken = (r: LarkApiResult) =>
    !r.ok && r.code === PARAM_INVALID_CODE && /already exists/i.test(String(r.msg ?? ''));

  let actualName = name;
  let created = await createGroup(name);

  if (isNameTaken(created)) {
    // 退避前先按名再反查一次：能复用就复用（分页/时序导致的假「查不到」）。
    const raced = await findFeedGroupByName(host, userToken, name);
    if (raced) {
      logger.info(`[session-tag] feed group "${name}" reported as already existing; reused ${raced} instead of falling back`);
      return { groupId: raced, actualName: name };
    }
  }

  if (isNameTaken(created)) {
    // 分组名用户级全局唯一，但操作权限按创建应用隔离——本 app 的 list 看不到、
    // 也建不了同名组（典型：多个 bot 应用都配了同一个名字 / 换 app 重装）。自动
    // 退避为「<bot 显示名>会话」：关键区分信息前置——侧边栏宽度只显示前几个字，
    // 「配置名·bot名」的后缀式命名会把 bot 名截没（实测反馈）。
    const scoped = botScopedTagName(fallbackBotLabel(larkAppId), localeForBot(larkAppId));
    // 第二档带 app 尾号消歧：默认名本来就是「<bot 名>会话」时第一档是同名空转，
    // 只有「两个应用的 bot 显示名也撞了」才会走到这里——难看总好过建不出分组。
    const disambiguator = `·${cfg.larkAppId.slice(-4)}`;
    const candidates = [
      scoped,
      botScopedTagName(fallbackBotLabel(larkAppId), localeForBot(larkAppId), disambiguator),
    ].filter(c => c !== name);
    for (const candidate of candidates) {
      logger.warn(
        `[session-tag] feed group name "${actualName}" is taken by another app's group (per-user unique, `
        + `per-app operable); falling back to "${candidate}"`,
      );
      actualName = candidate;
      // 退避名也可能已由本 app 早先建过（cache 丢失场景）——先查再建。
      const existingFallback = await findFeedGroupByName(host, userToken, candidate);
      created = existingFallback
        ? { ok: true, code: 0, data: { group_id: existingFallback } }
        : await createGroup(candidate);
      if (!isNameTaken(created)) break;
    }
  }

  if (!created.ok) {
    logger.warn(`[session-tag] feed group create "${actualName}" failed: code=${created.code} ${created.msg}`);
    if (created.authProblem) {
      ctx.authRequired = true;
      if (!ctx.suppressAuthNudge) void maybeNudgeOwnerForAuth(larkAppId, ownerOpenId, `code_${created.code}`, { operation: 'tag', chatId: ctx.chatId });
    }
    return null;
  }
  const groupId = created.data?.group_id;
  if (typeof groupId !== 'string' || !groupId) {
    logger.warn(`[session-tag] feed group create "${actualName}" returned no group_id`);
    return null;
  }
  return { groupId, actualName };
}

/**
 * 确保本 app 手上有一个**可用**的 feed group，返回它的 id + 实际名。
 * 顺序：缓存命中 → 按名反查复用 → 新建（撞名先反查、再退避候选）→ 配置名变了才改名。
 *
 * 自愈点：改名撞上「分组已被用户删掉」时不卡死在改名这一步——丢掉野指针后重走
 * 反查/新建，本次打标继续。丢缓存后缓存里已经没有 groupId，递归只会走新建分支，
 * 不可能再绕回改名，加上 budget 兜底，最多自愈一次。
 */
async function ensureFeedGroupUnlocked(ctx: FeedGroupCtx): Promise<ResolvedFeedGroup | null> {
  const { larkAppId, ownerOpenId, host, userToken, name } = ctx;
  const cached = readOwnerFeedGroup(loadCache(larkAppId), ownerOpenId);

  if (!cached.groupId) {
    // Reuse an existing same-name group first (multi-bot / reinstall dedup).
    const existing = await findFeedGroupByName(host, userToken, name);
    if (existing) {
      mutateCache(larkAppId, cache => {
        // 复用到的分组实际名就等于目标名，configuredName 一起写上——否则自愈重建后
        // 缓存里少了 configuredName，下次打标会莫名其妙多发一次 rename。
        writeOwnerFeedGroup(cache, ownerOpenId, { groupId: existing, name, configuredName: name });
        return { changed: true, value: undefined };
      });
      logger.info(`[session-tag] reusing existing feed group "${name}" → ${existing}`);
      return { groupId: existing, actualName: name };
    }

    const made = await createOrReuseFeedGroup(ctx);
    if (!made) return null;
    mutateCache(larkAppId, cache => {
      writeOwnerFeedGroup(cache, ownerOpenId, {
        groupId: made.groupId,
        name: made.actualName,
        configuredName: name,
      });
      return { changed: true, value: undefined };
    });
    logger.info(`[session-tag] feed group "${made.actualName}" → ${made.groupId}`);
    return made;
  }

  let actualName = cached.name ?? name;
  if ((cached.configuredName ?? cached.name) !== name) {
    // 配置名变更才触发改名；对比 configuredName 而非实际名，避免退避名（name·bot）
    // 与配置名的固有差异导致每次建群都空转一次 rename。
    if (cached.name === name) {
      // 分组当前实际名已经就是目标名（典型：旧默认名下退避成「<bot 名>会话」，而新
      // 默认名恰好等于它）。同名 rename 会被飞书判 230001 already exists → 失败分支
      // 不写 configuredName → 每次打标都白跑一次。这里只把 configuredName 对齐。
      mutateCache(larkAppId, cache => {
        writeOwnerFeedGroup(cache, ownerOpenId, {
          groupId: cached.groupId!,
          name,
          configuredName: name,
        });
        return { changed: true, value: undefined };
      });
      actualName = name;
      logger.info(`[session-tag] feed group already named "${name}"; aligned configuredName without rename`);
    } else {
      const renamed = await callFeedGroupApi(host, userToken, 'PUT',
        `/open-apis/im/v1/groups/${encodeURIComponent(cached.groupId)}`, {
          feed_group_updater: { name, update_fields: [1] },
        });
      if (renamed.ok) {
        mutateCache(larkAppId, cache => {
          writeOwnerFeedGroup(cache, ownerOpenId, {
            groupId: cached.groupId!,
            name,
            configuredName: name,
          });
          return { changed: true, value: undefined };
        });
        actualName = name;
        logger.info(`[session-tag] feed group renamed → "${name}"`);
      } else if (isFeedGroupGone(renamed) && spendHeal(ctx.budget)) {
        logger.info(
          `[session-tag] feed group "${cached.name}" (${cached.groupId}) no longer exists (code=${renamed.code}) `
          + `on rename; dropped cache, rebuilding as "${name}"`,
        );
        forgetFeedGroup(larkAppId, ownerOpenId, cached.groupId);
        const rebuilt = await ensureFeedGroupUnlocked(ctx);
        if (rebuilt) {
          logger.info(`[session-tag] feed group rebuilt/reused "${rebuilt.actualName}" (${rebuilt.groupId})`);
        }
        return rebuilt;
      } else {
        logger.warn(`[session-tag] feed group rename failed (keeping old name): code=${renamed.code} ${renamed.msg}`);
      }
    }
  }
  return { groupId: cached.groupId, actualName };
}

function ensureFeedGroup(ctx: FeedGroupCtx): Promise<ResolvedFeedGroup | null> {
  return serializeGroupOp(`feed:${ctx.larkAppId}:${ctx.ownerOpenId}`, () => ensureFeedGroupUnlocked(ctx));
}

type TagOutcome = 'ok' | 'auth_required' | 'failed';

async function tagViaFeedGroup(
  larkAppId: string,
  chatId: string,
  ownerOpenId: string,
  name: string,
  options: FeedGroupTagOptions,
): Promise<TagOutcome> {
  const cfg = getBot(larkAppId).config;
  const brand = normalizeBrand(cfg.brand);
  const host = larkHosts(brand, cfg.openApiBaseUrl).openApi;

  // Owner 个人功能：飞书「消息分组」是 owner 自己的收件箱侧边栏，bot 没有收件箱，
  // 所以这里始终用 owner 本人的 token，跟本轮消息是谁发的无关。
  const userToken = await resolveOwnerUserToken(cfg.larkAppId, cfg.larkAppSecret, brand, ownerOpenId, cfg.openApiBaseUrl);
  if (!userToken) {
    logger.info(`[session-tag] no user token for ${larkAppId}; skip feed-group tagging ${chatId.substring(0, 12)}`);
    if (!options.suppressAuthNudge) void maybeNudgeOwnerForAuth(larkAppId, ownerOpenId, 'no_token', { operation: 'tag', chatId });
    return 'auth_required';
  }

  const ctx: FeedGroupCtx = {
    larkAppId, chatId, ownerOpenId, host, userToken, name, budget: { left: 1 },
    suppressAuthNudge: options.suppressAuthNudge === true,
  };
  let group = await ensureFeedGroup(ctx);
  if (!group) return ctx.authRequired ? 'auth_required' : 'failed';

  const addItem = (groupId: string) => callFeedGroupApi(host, userToken, 'POST',
    `/open-apis/im/v1/groups/${encodeURIComponent(groupId)}/batch_add_item`, {
      items: [{ feed_id: chatId, feed_type: 'chat' }],
    });

  let added = await addItem(group.groupId);
  if (isFeedGroupGone(added) && spendHeal(ctx.budget)) {
    // 用户在侧边栏手动删了分组 → 缓存里的 groupId 成了野指针，飞书回 230004。
    // 丢缓存 → 按名反查复用 / 新建 → **只重试一次**；再失败走下面的原失败路径。
    logger.info(
      `[session-tag] feed group "${group.actualName}" (${group.groupId}) no longer exists (code=${added.code}); `
      + 'dropped cache and rebuilding by name',
    );
    forgetFeedGroup(larkAppId, ownerOpenId, group.groupId);
    const rebuilt = await ensureFeedGroup(ctx);
    if (!rebuilt) return ctx.authRequired ? 'auth_required' : 'failed';
    group = rebuilt;
    logger.info(`[session-tag] feed group rebuilt/reused "${group.actualName}" (${group.groupId}); retrying tag`);
    added = await addItem(group.groupId);
  }
  if (!added.ok) {
    logger.warn(`[session-tag] feed group add ${chatId.substring(0, 12)} failed: code=${added.code} ${added.msg}`);
    if (added.authProblem) {
      if (!ctx.suppressAuthNudge) void maybeNudgeOwnerForAuth(larkAppId, ownerOpenId, `code_${added.code}`, { operation: 'tag', chatId });
      return 'auth_required';
    }
    return 'failed';
  }
  const failed = added.data?.failed_items;
  if (Array.isArray(failed) && failed.length > 0) {
    logger.warn(`[session-tag] feed group add ${chatId.substring(0, 12)} partially failed: ${JSON.stringify(failed)}`);
    return 'failed';
  }
  setSessionGroupFeedGroup(chatId, ownerOpenId, group.groupId);
  logger.info(`[session-tag] tagged ${chatId.substring(0, 12)} into feed group "${group.actualName}" (${group.groupId})`);
  return 'ok';
}

/** Explicit /g tag: belongs to the invoking user, never the configured owner.
 * No per-app cache: callers can request different names/users on every call. */
export async function addCreatedChatToFeedGroup(larkAppId: string, chatId: string, openId: string, name: string): Promise<void> {
  const trimmedOpenId = typeof openId === 'string' ? openId.trim() : '';
  const trimmedChatId = typeof chatId === 'string' ? chatId.trim() : '';
  const trimmedName = typeof name === 'string' ? name.trim() : '';
  if (!trimmedOpenId || !trimmedChatId || !trimmedName || Array.from(trimmedName).length > MAX_SESSION_TAG_NAME_CODEPOINTS) {
    throw new Error('Invalid tag user or name');
  }
  const cfg = getBot(larkAppId).config;
  const brand = normalizeBrand(cfg.brand);
  const host = larkHosts(brand, cfg.openApiBaseUrl).openApi;
  const signal = AbortSignal.timeout(10_000);
  const token = await resolveUserToken(larkAppId, cfg.larkAppSecret, brand, trimmedOpenId, signal, cfg.openApiBaseUrl);
  signal.throwIfAborted();
  if (!token) throw new Error('User authorization required: /login --scope im:feed_group_v1:read im:feed_group_v1:write offline_access');
  let groupId = await findFeedGroupByName(host, token, trimmedName, signal, true);
  if (!groupId) {
    const created = await callFeedGroupApi(host, token, 'POST', '/open-apis/im/v1/groups', {
      feed_group_creator: { type: 'normal', name: trimmedName },
    }, signal);
    if (!created.ok) {
      // Another request can have created the same name after our lookup.
      if (created.code === PARAM_INVALID_CODE && /already exists/i.test(created.msg ?? '')) {
        groupId = await findFeedGroupByName(host, token, trimmedName, signal, true);
      }
      if (!groupId) throw new Error(`Tag creation failed: ${created.code ?? ''} ${created.msg ?? ''}`);
    } else groupId = created.data?.group_id;
  }
  if (!groupId) throw new Error('Tag creation returned no group ID');
  const item = { feed_id: trimmedChatId, feed_type: 'chat' };
  const path = `/open-apis/im/v1/groups/${encodeURIComponent(groupId)}`;
  const added = await callFeedGroupApi(host, token, 'POST', `${path}/batch_add_item`, { items: [item] }, signal);
  if (!added.ok || added.data?.failed_items?.length) throw new Error(`Tag insertion failed: ${added.code ?? ''} ${added.msg ?? ''}`);
  const readback = await callFeedGroupApi(host, token, 'POST', `${path}/batch_query_item`, { items: [item] }, signal);
  const items = readback.data?.items ?? readback.data?.feeds;
  if (!readback.ok || readback.data?.failed_items?.length || !Array.isArray(items)
    || !items.some((x: any) => {
      const entry = x.feed ?? x.item ?? x;
      return entry.feed_id === trimmedChatId && (entry.feed_type === undefined || entry.feed_type === 'chat');
    })) {
    throw new Error(`Tag membership could not be verified: ${readback.code ?? ''} ${readback.msg ?? ''}`);
  }
}

// ─── entry point ─────────────────────────────────────────────────────────────

/**
 * Effective tag mode for a `sessionGroup.tag` config block. Default
 * `feed-group`: per-user message grouping usable on any tenant with a
 * one-time OAuth — unlike `chat-tag`, whose tenant scopes are missing from the
 * scope catalog (Feishu hasn't opened the capability; see the file header).
 */
export function resolveTagMode(
  tag: { mode?: 'chat-tag' | 'feed-group' | 'off' } | undefined,
): 'chat-tag' | 'feed-group' | 'off' {
  return tag?.mode ?? 'feed-group';
}

/**
 * Tag one freshly-born session group per the bot's `sessionGroup.tag` config.
 * Fire-and-forget from the birth flow — never throws.
 */
async function applySessionGroupTag(
  larkAppId: string,
  chatId: string,
  ownerOpenId: string,
  options: FeedGroupTagOptions,
): Promise<TagOutcome> {
  try {
    const state = getBot(larkAppId);
    const tag = state.config.sessionGroup?.tag ?? {};
    const mode = resolveTagMode(tag);
    if (mode === 'off') return 'ok';
    // 两种模式共用同一条回落链：配置名 → 「<bot 显示名>会话」→ 旧默认名。
    const locale = localeForBot(larkAppId);
    const botDisplayName = botDisplayLabel(state);
    const resolvedName = resolveSessionTagName({
      configuredName: tag.name,
      botDisplayName,
      locale,
    });
    const name = preserveLegacyBoundDefaultName({
      larkAppId, mode, ownerOpenId, configuredName: tag.name, botDisplayName, locale, resolvedName,
    });
    if (mode === 'feed-group') return await tagViaFeedGroup(larkAppId, chatId, ownerOpenId, name, options);
    await tagViaChatTag(larkAppId, chatId, ownerOpenId, name);
    return 'ok';
  } catch (err) {
    logger.warn(`[session-tag] tagging ${chatId.substring(0, 12)} threw: ${err}`);
    return 'failed';
  }
}

/** In-flight chat-level birth/close operations serialized per (appId, chatId, ownerOpenId). */
const pendingTags = new Map<string, Promise<unknown>>();

function serializeChatTagOp<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = pendingTags.get(key) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  const settled = run.then(() => undefined, () => undefined);
  pendingTags.set(key, settled);
  void settled.finally(() => {
    if (pendingTags.get(key) === settled) pendingTags.delete(key);
  });
  return run;
}

function tagSessionGroupDetailed(
  larkAppId: string,
  chatId: string,
  ownerOpenId: string,
  options: FeedGroupTagOptions = {},
): Promise<TagOutcome> {
  const key = JSON.stringify([larkAppId, chatId, ownerOpenId]);
  return serializeChatTagOp(key, () => applySessionGroupTag(larkAppId, chatId, ownerOpenId, options));
}

/** Tag at birth, retaining the promise until close can safely follow its writes. */
export async function tagSessionGroup(
  larkAppId: string,
  chatId: string,
  ownerOpenId: string,
  options: FeedGroupTagOptions = {},
): Promise<boolean> {
  return (await tagSessionGroupDetailed(larkAppId, chatId, ownerOpenId, options)) === 'ok';
}

/** Outcome is separate from session closure: a labeling failure never reopens it. */
export type ClosedSessionTagResult =
  | { status: 'skipped' }
  | { status: 'updated'; name: string }
  | { status: 'failed' };

type ClosedSessionTagDetailedResult = ClosedSessionTagResult & { authRequired?: boolean };

async function tagClosedSessionGroupDetailed(
  larkAppId: string,
  chatId: string,
  sessionId: string,
  options: FeedGroupTagOptions = {},
): Promise<ClosedSessionTagDetailedResult> {
  try {
    const state = getBot(larkAppId);
    const tag = state.config.sessionGroup?.tag;
    const name = clampSessionTagName(tag?.closedName ?? '');
    if (!name || resolveTagMode(tag) !== 'feed-group') return { status: 'skipped' };
    const entry = getSessionGroup(chatId);
    if (!entry || entry.lastSessionId !== sessionId) {
      return { status: 'skipped' };
    }
    const owner = entry.ownerOpenId;
    const key = JSON.stringify([larkAppId, chatId, owner]);
    return await serializeChatTagOp(key, async (): Promise<ClosedSessionTagDetailedResult> => {
      const handleAuthProblem = (reason: string): ClosedSessionTagDetailedResult => {
        if (!options.suppressAuthNudge) {
          void maybeNudgeOwnerForAuth(larkAppId, owner, reason, { operation: 'close', chatId, sessionId });
        }
        return { status: 'failed', authRequired: true };
      };
      try {
        const current = getSessionGroup(chatId);
        if (!current || current.ownerOpenId !== owner || current.lastSessionId !== sessionId) return { status: 'skipped' };
        const cfg = state.config;
        const brand = normalizeBrand(cfg.brand);
        const host = larkHosts(brand, cfg.openApiBaseUrl).openApi;
        const token = await resolveOwnerUserToken(cfg.larkAppId, cfg.larkAppSecret, brand, owner, cfg.openApiBaseUrl);
        if (!token) {
          return handleAuthProblem('no_token');
        }
        const signal = AbortSignal.timeout(10_000);
        // Older groups have no per-chat snapshot. Resolve their active name from
        // this owner's own cache/default rather than another user's cached group.
        const locale = localeForBot(larkAppId);
        const botDisplayName = botDisplayLabel(state);
        const resolvedActiveName = resolveSessionTagName({
          configuredName: tag?.name, botDisplayName, locale,
        });
        const ownerCached = readOwnerFeedGroup(loadCache(larkAppId), owner);
        const activeName = ownerCached.name ?? preserveLegacyBoundDefaultName({
          larkAppId,
          mode: 'feed-group',
          ownerOpenId: owner,
          configuredName: tag?.name,
          botDisplayName,
          locale,
          resolvedName: resolvedActiveName,
        });
        const refreshed = getSessionGroup(chatId);
        if (!refreshed || refreshed.ownerOpenId !== owner || refreshed.lastSessionId !== sessionId) return { status: 'skipped' };
        const sourceId = refreshed.feedGroupId
          ?? await findFeedGroupByName(host, token, activeName, signal, true);
        let targetId = await findFeedGroupByName(host, token, name, signal, true);
        if (!targetId) {
          const created = await callFeedGroupApi(host, token, 'POST', '/open-apis/im/v1/groups', {
            feed_group_creator: { type: 'normal', name },
          }, signal);
          if (created.ok && typeof created.data?.group_id === 'string') targetId = created.data.group_id;
          // A concurrent close may have created the exact target. Never fall back
          // to the active tag's name (the birth helper's fallback is unsuitable).
          else if (created.code === PARAM_INVALID_CODE && /already exists/i.test(created.msg ?? '')) {
            targetId = await findFeedGroupByName(host, token, name, signal, true);
          } else if (created.authProblem) {
            logger.warn(`[session-tag] closed group create failed: code=${created.code} ${created.msg}`);
            return handleAuthProblem(created.code !== undefined ? `code_${created.code}` : 'auth_error');
          }
          if (!targetId) return { status: 'failed' };
        }
        const items = { items: [{ feed_id: chatId, feed_type: 'chat' }] };
        const added = await callFeedGroupApi(host, token, 'POST',
          `/open-apis/im/v1/groups/${encodeURIComponent(targetId)}/batch_add_item`, items, signal);
        if (!added.ok || (Array.isArray(added.data?.failed_items) && added.data.failed_items.length > 0)) {
          logger.warn(`[session-tag] closed group add failed: code=${added.code}`);
          if (added.authProblem) {
            return handleAuthProblem(added.code !== undefined ? `code_${added.code}` : 'auth_error');
          }
          return { status: 'failed' };
        }
        if (sourceId && sourceId !== targetId) {
          const removed = await callFeedGroupApi(host, token, 'POST',
            `/open-apis/im/v1/groups/${encodeURIComponent(sourceId)}/batch_remove_item`, items, signal);
          // A retry after the remove already succeeded reports the exact chat as
          // absent (230005); treat that as done so the durable continuation drains.
          const alreadyAbsent = feedItemAlreadyAbsent(removed.data, chatId);
          if ((!removed.ok && !isFeedGroupGone(removed) && !alreadyAbsent)
            || (Array.isArray(removed.data?.failed_items) && removed.data.failed_items.length > 0 && !alreadyAbsent)) {
            logger.warn(`[session-tag] active group removal failed: code=${removed.code}`);
            if (removed.authProblem) {
              return handleAuthProblem(removed.code !== undefined ? `code_${removed.code}` : 'auth_error');
            }
            return { status: 'failed' };
          }
        }
        logger.info(`[session-tag] moved closed chat ${chatId.substring(0, 12)} into "${name}"`);
        return { status: 'updated', name };
      } catch (err) {
        logger.warn(`[session-tag] closed group tagging failed: ${err}`);
        if (err instanceof FeedGroupLookupError && err.authProblem) {
          return handleAuthProblem(err.code !== undefined ? `code_${err.code}` : 'auth_error');
        }
        return { status: 'failed' };
      }
    });
  } catch (err) {
    logger.warn(`[session-tag] closed group tagging failed: ${err}`);
    return { status: 'failed' };
  }
}

/**
 * Move one successfully closed session group's chat into its configured personal
 * feed group. Uses the birth owner's OAuth, adds before removing, and never
 * renames/deletes the shared active group. Called only by explicit /close.
 */
export async function tagClosedSessionGroup(
  larkAppId: string,
  chatId: string,
  sessionId: string,
  options: FeedGroupTagOptions = {},
): Promise<ClosedSessionTagResult> {
  const result = await tagClosedSessionGroupDetailed(larkAppId, chatId, sessionId, options);
  if (result.status === 'updated') return { status: 'updated', name: result.name };
  return { status: result.status };
}
