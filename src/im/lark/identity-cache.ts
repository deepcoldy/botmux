/**
 * User / bot identity cache for prompt injection.
 *
 * Lark events only carry the sender's open_id (no name). To inject a
 * `<sender name="张三" email="zhangsan@example.com" ... />` tag into the CLI
 * prompt we need an identity dictionary keyed by open_id. Three population
 * sources, ordered by cost:
 *
 *   1. mentions — free. Lark mention payloads carry (name, open_id) pairs,
 *      so every @ that flows through us teaches the cache.
 *   2. sender — free, but only learns open_id + type, not name.
 *   3. contact API — `contact.v3.user.get` for users; used to fill a missing
 *      name and email. Requires `contact:user.base:readonly` plus
 *      `contact:user.email:readonly` for the email field (both are already in
 *      the setup scope manifest).
 *
 * Scope: per Lark app. Open_id values are app-scoped on Lark's side, so the
 * cache file follows the same `identities-${larkAppId}.json` shape as the
 * existing `bot-openids-${larkAppId}.json`. The two files are deliberately
 * kept separate: bot-openids doubles as a "trusted botmux peer" routing
 * signal, and merging would entangle that with the display-name dictionary.
 */
import { readFileSync, writeFileSync, mkdirSync, renameSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { getBotClient } from '../../bot-registry.js';
import { config } from '../../config.js';
import { logger } from '../../utils/logger.js';
import { larkGet, getMessageDetail, getLarkErrorCode } from './client.js';
import { LARK_CODE_APP_SCOPE_MISSING, classifyContactErrorCode } from './lark-errors.js';

export type IdentityType = 'user' | 'bot' | 'app' | 'unknown';

export interface IdentityRecord {
  openId: string;
  type: IdentityType;
  name?: string;
  email?: string;
  avatarUrl?: string;
  /** A successful contact API lookup, including a valid "no email" result. */
  contactResolvedAt?: number;
  source: 'sender' | 'mention' | 'contact_api' | 'message_api' | 'bot_cross_ref' | 'bot_info';
  updatedAt: number;
}

const stores = new Map<string, Map<string, IdentityRecord>>();
const inflight = new Map<string, Promise<void>>();
/** Request sequence that tripped the per-app breaker; code0 can recover it. */
const scopeUnavailable = new Map<string, number>();
const dirty = new Set<string>();
let flushTimer: NodeJS.Timeout | null = null;

/**
 * Bounded negative cache for deterministic Contact API display-profile errors
 * (e.g. 41050 user outside app contact visibility range, 41012 no such user,
 * 40001 invalid param, 99992361 cross-app open_id). Without this cache,
 * `resolveSender()` re-queries `contact/v3/users/:open_id` on every single
 * message because `contactResolvedAt` stays unset — flooding Feishu with
 * doomed HTTP 400 calls. Transient/network/rate-limit errors are never cached.
 */
const CONTACT_NEGATIVE_CACHE_TTL_MS = 10 * 60_000;
const CONTACT_NEGATIVE_CACHE_MAX = 2_000;
const contactNegativeProfiles = new Map<string, number>();

/** Total request order shared by sender, strict and owner Contact lookups. */
let contactRequestSeq = 0;
const contactSuccessSeqByApp = new Map<string, number>();
/** Latest deterministic profile verdict per app×open_id; transient errors do not advance it. */
const contactProfileVerdictSeqByKey = new Map<string, number>();

function advanceContactProfileVerdict(key: string, requestSeq: number): boolean {
  if ((contactProfileVerdictSeqByKey.get(key) ?? 0) > requestSeq) return false;
  contactProfileVerdictSeqByKey.set(key, requestSeq);
  return true;
}

function rememberContactNegative(larkAppId: string, openId: string, requestSeq: number): void {
  const key = `${larkAppId}:${openId}`;
  if (!advanceContactProfileVerdict(key, requestSeq)) return;
  if (contactNegativeProfiles.size >= CONTACT_NEGATIVE_CACHE_MAX) {
    const oldest = contactNegativeProfiles.keys().next().value;
    if (oldest !== undefined) contactNegativeProfiles.delete(oldest);
  }
  contactNegativeProfiles.set(key, Date.now());

  // A newer negative supersedes an older code0 even when the success settled
  // first. Preserve display fields, but clear the permanent success marker via
  // the normal dirty/flush path so the negative TTL can eventually be retried.
  const store = getStore(larkAppId);
  const existing = store.get(openId);
  if (existing?.contactResolvedAt) {
    store.set(openId, { ...existing, contactResolvedAt: undefined, updatedAt: Date.now() });
    schedulePersist(larkAppId);
  }
}

/**
 * A code0 response proves Contact scope at that request's position in the
 * total order. It supersedes an older scope error even when that error settles
 * later; conversely, an older success must not clear a newer breaker.
 */
function markContactSuccess(larkAppId: string, requestSeq: number): void {
  if (requestSeq > (contactSuccessSeqByApp.get(larkAppId) ?? 0)) {
    contactSuccessSeqByApp.set(larkAppId, requestSeq);
  }
  const failedRequest = scopeUnavailable.get(larkAppId);
  if (failedRequest !== undefined && failedRequest < requestSeq) {
    scopeUnavailable.delete(larkAppId);
  }
}

function tripContactScopeBreaker(
  larkAppId: string,
  requestSeq: number,
  degradedPath: 'sender' | 'owner',
): void {
  if ((contactSuccessSeqByApp.get(larkAppId) ?? 0) > requestSeq) return;
  const failedRequest = scopeUnavailable.get(larkAppId);
  if (failedRequest !== undefined && failedRequest >= requestSeq) return;
  scopeUnavailable.set(larkAppId, requestSeq);
  if (failedRequest === undefined) {
    const degradation = degradedPath === 'sender'
      ? 'sender name 解析将降级到 open_id'
      : 'bot owner 解析将跳过 Contact API';
    logger.warn(
      `[identity] [${larkAppId}] contact:user.base:readonly 未开通，${degradation} (code=99991672)`,
    );
  }
}

const FLUSH_DEBOUNCE_MS = 2_000;

/** Per-step display-identity budget; strict owner verification has its own cutoff. */
function senderResolveTimeoutMs(): number {
  const value = Number(process.env.BOTMUX_SENDER_RESOLVE_TIMEOUT_MS);
  return Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647 ? value : 800;
}

function cacheFile(larkAppId: string): string {
  return join(config.session.dataDir, `identities-${larkAppId}.json`);
}

function getStore(larkAppId: string): Map<string, IdentityRecord> {
  let store = stores.get(larkAppId);
  if (store) return store;
  store = new Map();
  stores.set(larkAppId, store);
  try {
    const fp = cacheFile(larkAppId);
    if (existsSync(fp)) {
      const data: IdentityRecord[] = JSON.parse(readFileSync(fp, 'utf-8'));
      let n = 0;
      for (const rec of data) {
        if (rec?.openId) {
          store.set(rec.openId, rec);
          n++;
        }
      }
      if (n > 0) logger.info(`[identity] hydrated ${n} records for ${larkAppId} from ${fp}`);
    }
  } catch (err: any) {
    logger.warn(`[identity] failed to hydrate ${larkAppId}: ${err?.message ?? err}`);
  }
  return store;
}

function schedulePersist(larkAppId: string): void {
  dirty.add(larkAppId);
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushAll();
  }, FLUSH_DEBOUNCE_MS);
}

function flushAll(): void {
  const appIds = [...dirty];
  dirty.clear();
  for (const appId of appIds) {
    const store = stores.get(appId);
    if (!store) continue;
    try {
      const fp = cacheFile(appId);
      mkdirSync(dirname(fp), { recursive: true });
      const tmp = `${fp}.tmp`;
      writeFileSync(tmp, JSON.stringify([...store.values()], null, 2) + '\n');
      renameSync(tmp, fp);
    } catch (err: any) {
      logger.warn(`[identity] flush ${appId} failed: ${err?.message ?? err}`);
    }
  }
}

/** Best-effort flush on shutdown — pairs with the debounce above. */
export function flushIdentityCacheSync(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  flushAll();
}

/**
 * Merge a partial identity record into the cache. Existing `name`, `email`, and
 * `avatarUrl` are preserved unless the incoming record carries a real value (no
 * clobbering). Existing `type` is only overridden when the incoming value is
 * more specific (anything other than `unknown`).
 */
export function recordIdentity(
  larkAppId: string,
  rec: {
    openId: string;
    type?: IdentityType;
    name?: string;
    email?: string;
    avatarUrl?: string;
    contactResolvedAt?: number;
    source?: IdentityRecord['source'];
  },
): void {
  if (!rec.openId) return;
  const store = getStore(larkAppId);
  const existing = store.get(rec.openId);
  const incomingType = rec.type && rec.type !== 'unknown' ? rec.type : undefined;
  const avatarUrl = typeof rec.avatarUrl === 'string' && rec.avatarUrl.trim()
    ? rec.avatarUrl.trim()
    : existing?.avatarUrl;
  const merged: IdentityRecord = {
    openId: rec.openId,
    type: incomingType ?? existing?.type ?? 'unknown',
    name: rec.name ?? existing?.name,
    email: rec.email ?? existing?.email,
    ...(avatarUrl ? { avatarUrl } : {}),
    contactResolvedAt: rec.contactResolvedAt ?? existing?.contactResolvedAt,
    source: rec.source ?? existing?.source ?? 'sender',
    updatedAt: Date.now(),
  };
  // Skip persist when nothing meaningful changed — avoids disk churn from
  // every sender event re-bumping updatedAt.
  if (
    existing
    && existing.type === merged.type
    && existing.name === merged.name
    && existing.email === merged.email
    && existing.avatarUrl === merged.avatarUrl
    && existing.contactResolvedAt === merged.contactResolvedAt
  ) {
    return;
  }
  store.set(rec.openId, merged);
  schedulePersist(larkAppId);
}

/**
 * Learn (open_id, name) pairs from a parsed message's mentions. Free path —
 * no API call. Mentions don't carry sender_type, so we leave `type` as
 * `unknown` and let a subsequent sender event (or bot cross-ref lookup) tighten
 * it.
 */
export function learnFromMentions(
  larkAppId: string,
  mentions?: Array<{ name: string; openId?: string }>,
): void {
  if (!mentions || mentions.length === 0) return;
  for (const m of mentions) {
    if (!m.openId || !m.name) continue;
    recordIdentity(larkAppId, { openId: m.openId, name: m.name, source: 'mention' });
  }
}

export function getIdentity(larkAppId: string, openId: string): IdentityRecord | undefined {
  return getStore(larkAppId).get(openId);
}

/**
 * Search only this app's already-cached identities. This deliberately never
 * calls Contact API: a picker can suggest recent contacts without turning an
 * unscoped display-name cache into a tenant-wide people search.
 *
 * Name and email matching is case-insensitive substring matching. Results are
 * deduped by the store's open_id key, ordered by recency with an open_id
 * tie-breaker, and bounded so ambiguity cannot depend on Map insertion order.
 */
export function searchIdentityCache(larkAppId: string, keyword: string, limit = 20): IdentityRecord[] {
  const query = keyword.trim().toLowerCase();
  const max = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 20;
  if (!query || max === 0) return [];
  return [...getStore(larkAppId).values()]
    .filter(rec => {
      const name = typeof rec.name === 'string' ? rec.name.toLowerCase() : '';
      const email = typeof rec.email === 'string' ? rec.email.toLowerCase() : '';
      return name.includes(query) || email.includes(query);
    })
    .sort((a, b) => (b.updatedAt - a.updatedAt)
      || (a.openId < b.openId ? -1 : a.openId > b.openId ? 1 : 0))
    .slice(0, max);
}

function profileAvatarUrl(user: any): string | undefined {
  const raw = user?.avatar?.avatar_72 ?? user?.avatar?.avatar_240;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/**
 * Best-effort name resolution. Returns the cached name on hit; on miss for a
 * user open_id, calls `contact.v3.user.get` with a budget and updates the
 * cache. Bots/apps skip the API (no public contact endpoint). Failures
 * (permission denied, network, timeout) degrade silently to `undefined`.
 *
 * When the bot lacks `contact:user.base:readonly`, the first 99991672 from
 * the API trips a per-app circuit breaker so subsequent calls short-circuit
 * without burning quota.
 */
export async function resolveName(larkAppId: string, openId: string): Promise<string | undefined> {
  if (!openId) return undefined;
  const cached = getIdentity(larkAppId, openId);
  if (cached?.name) return cached.name;
  await ensureContactProfile(larkAppId, openId);
  return getIdentity(larkAppId, openId)?.name;
}

/**
 * Ensure a human identity has had one successful contact profile lookup.
 * Unlike resolveName, this intentionally does not short-circuit on a cached
 * display name: name may have come from a mention/message while email is still
 * unknown. Successful empty profiles are negative-cached via contactResolvedAt.
 */
async function ensureContactProfile(larkAppId: string, openId: string): Promise<void> {
  if (!openId) return;
  const cached = getIdentity(larkAppId, openId);
  if (cached?.type === 'bot' || cached?.type === 'app') return undefined;

  const key = `${larkAppId}:${openId}`;
  // An existing retry wins over every cached short-circuit: an older success,
  // negative or scope error may have settled while the retry was in flight.
  // Joining cannot add a Contact call and lets the newest attempt decide.
  let pending = inflight.get(key);
  if (!pending) {
    if (cached?.contactResolvedAt) return;
    if (scopeUnavailable.has(larkAppId)) return;
    const negativeAt = contactNegativeProfiles.get(key);
    if (negativeAt !== undefined) {
      if (Date.now() - negativeAt < CONTACT_NEGATIVE_CACHE_TTL_MS) return;
      contactNegativeProfiles.delete(key);
    }

    const requestSeq = ++contactRequestSeq;
    pending = fetchUserProfile(larkAppId, openId, requestSeq);
    inflight.set(key, pending);
    // Identity-guarded cleanup. A request that times out is evicted by the
    // catch below; if its underlying fetch later settles, we must NOT clobber
    // whatever inflight entry now lives there — that entry belongs to a
    // newer caller. Comparing by reference catches both this race and the
    // simple "settled normally" case.
    //
    // `.then(cleanup, cleanup)` (not `.finally`) so a future fetchUserProfile
    // refactor that rejects can't leave the returned cleanup promise as an
    // unhandled rejection. Current fetchUserProfile swallows everything to
    // logger.debug, but that's an undocumented invariant we shouldn't rely on.
    const local = pending;
    const cleanup = () => { if (inflight.get(key) === local) inflight.delete(key); };
    void local.then(cleanup, cleanup);
  }

  try {
    await withTimeout(pending, senderResolveTimeoutMs());
  } catch {
    // withTimeout rejected → either the budget elapsed or the underlying
    // request errored. If the Lark SDK call hangs forever (no built-in
    // request timeout) the cleanup wired via local.then(...) above never
    // fires, and every subsequent caller would re-wait the full budget.
    // Evict here so the next caller starts a fresh attempt. Same identity
    // guard: only evict if the entry still IS our promise — otherwise we'd
    // race-clobber a newer caller's entry that arrived between our await
    // rejection and this line.
    if (inflight.get(key) === pending) inflight.delete(key);
  }
}

async function fetchUserProfile(
  larkAppId: string,
  openId: string,
  requestSeq: number,
): Promise<void> {
  try {
    const c = getBotClient(larkAppId);
    const res = await larkGet(c, `/open-apis/contact/v3/users/${encodeURIComponent(openId)}`, {
      user_id_type: 'open_id',
    });
    if (res?.code === 0) {
      markContactSuccess(larkAppId, requestSeq);
      const profileKey = `${larkAppId}:${openId}`;
      if (!advanceContactProfileVerdict(profileKey, requestSeq)) return;
      contactNegativeProfiles.delete(profileKey);
      const rawName: unknown = res.data?.user?.name;
      const rawEmail: unknown = res.data?.user?.email;
      const name = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : undefined;
      const email = typeof rawEmail === 'string' && rawEmail.trim() ? rawEmail.trim() : undefined;
      // Mark a successful lookup even when email is absent. Without this
      // negative cache, users who do not have an email would trigger a contact
      // API request on every message. Failed/time-out lookups never set it, so
      // a later turn can retry.
      recordIdentity(larkAppId, {
        openId,
        name,
        email,
        avatarUrl: profileAvatarUrl(res.data?.user),
        contactResolvedAt: Date.now(),
        type: 'user',
        source: 'contact_api',
      });
      return;
    }
    // 99991672 = app身份缺权限 (contact:user.base:readonly 没开)
    if (res?.code === LARK_CODE_APP_SCOPE_MISSING) {
      tripContactScopeBreaker(larkAppId, requestSeq, 'sender');
      return;
    }
    if (classifyContactErrorCode(res?.code)) {
      rememberContactNegative(larkAppId, openId, requestSeq);
    }
    logger.debug(
      `[identity] contact.user.get(${openId.substring(0, 12)}) code=${res?.code} msg=${res?.msg ?? ''}`,
    );
  } catch (err: any) {
    const code = getLarkErrorCode(err);
    if (code === LARK_CODE_APP_SCOPE_MISSING) {
      tripContactScopeBreaker(larkAppId, requestSeq, 'sender');
      return;
    }
    if (classifyContactErrorCode(code)) {
      rememberContactNegative(larkAppId, openId, requestSeq);
    }
    logger.debug(
      `[identity] contact.user.get(${openId.substring(0, 12)}) failed: ${err?.message ?? err}`,
    );
  }
}

/**
 * Best-effort name resolution via `im.v1.messages.get` with `with_sender_name=true`.
 * Unlike the contact API this covers BOTH user and bot senders and does NOT
 * require `contact:user.base:readonly` — the server returns the display name
 * for whoever sent the given message. Used as a last-resort fallback in the
 * live-event path, where the event itself carries only open_id.
 *
 * Best-effort: any failure (network, permission, message not found, name
 * absent) degrades silently to `undefined`. Wrapped in the same short budget
 * as the contact path so a slow API can't stall prompt injection. On success
 * the name is written to the cache keyed by the resolved sender's open_id, so
 * later messages from the same sender hit the cache without a re-fetch.
 */
export async function resolveNameViaMessage(
  larkAppId: string,
  openId: string,
  messageId: string,
  type: 'user' | 'bot',
): Promise<string | undefined> {
  if (!openId || !messageId) return undefined;
  try {
    const detail = await withTimeout(
      getMessageDetail(larkAppId, messageId, { userCardContent: false }),
      senderResolveTimeoutMs(),
    );
    const sender = detail?.items?.[0]?.sender;
    const name: unknown = sender?.sender_name;
    if (typeof name === 'string' && name.trim()) {
      const trimmed = name.trim();
      recordIdentity(larkAppId, { openId, name: trimmed, type, source: 'message_api' });
      return trimmed;
    }
  } catch (err: any) {
    logger.debug(
      `[identity] message.get sender_name for ${openId.substring(0, 12)} via ${messageId.substring(0, 12)} failed: ${err?.message ?? err}`,
    );
  }
  return undefined;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('identity-resolve-timeout')), ms);
    p.then(
      v => { clearTimeout(t); resolve(v); },
      e => { clearTimeout(t); reject(e); },
    );
  });
}

export interface ResolvedSender {
  openId: string;
  type: 'user' | 'bot';
  name?: string;
  email?: string;
}

/**
 * Resolve a human user from the authoritative contact API for a
 * security-sensitive current-turn identity check. Unlike resolveSender(), this
 * deliberately bypasses the persisted display cache: an old cached email must
 * not authorize a new credential operation.
 */
export async function resolveVerifiedUserIdentity(
  larkAppId: string,
  openId: string,
  requestOwned?:RequestOwnedIdentityQueryOptions,
): Promise<{ openId: string; type: 'user'; name?: string; email?: string } | undefined> {
  if(requestOwned)return fetchRequestOwnedVerifiedIdentity(larkAppId,openId,'open_id',requestOwned);
  if (!openId) return undefined;
  const requestSeq = ++contactRequestSeq;
  try {
    const c = getBotClient(larkAppId);
    const res = await larkGet(c, `/open-apis/contact/v3/users/${encodeURIComponent(openId)}`, {
      user_id_type: 'open_id',
    });
    if (res?.code === 0) markContactSuccess(larkAppId, requestSeq);
    const user = res?.code === 0 ? res?.data?.user : undefined;
    if (!user) return undefined;
    const rawName: unknown = user.name;
    const rawEmail: unknown = user.enterprise_email ?? user.email;
    const name = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : undefined;
    const email = typeof rawEmail === 'string' && rawEmail.trim() ? rawEmail.trim() : undefined;
    if (advanceContactProfileVerdict(`${larkAppId}:${openId}`, requestSeq)) {
      recordIdentity(larkAppId, {
        openId,
        name,
        email,
        avatarUrl: profileAvatarUrl(user),
        contactResolvedAt: Date.now(),
        type: 'user',
        source: 'contact_api',
      });
    }
    return { openId, type: 'user', name, email };
  } catch (err: any) {
    logger.debug(
      `[identity] strict contact lookup for ${openId.substring(0, 12)} failed: ${err?.message ?? err}`,
    );
    return undefined;
  }
}

interface VerifiedUnionIdentity {
  openId: string;
  unionId: string;
  type: 'user';
  name?: string;
  email?: string;
}

/** Request-owned branch only. The existing two-argument helpers retain their
 * shared token/cache/timeout contract. This branch never joins owner inflight
 * waiters and returns only after the actual SDK token+contact promise settles. */
export interface RequestOwnedIdentityQueryOptions {
  readonly signal:AbortSignal;
  /** Lower-only host/testing budget; expiry aborts transport, never just waiter. */
  readonly timeoutMs?:number;
}
async function fetchRequestOwnedVerifiedIdentity(
  larkAppId:string,id:string,idType:'open_id'|'union_id',options:RequestOwnedIdentityQueryOptions,
):Promise<{openId:string;type:'user';name?:string;email?:string;unionId?:string}|undefined>{
  if(options.signal.aborted || !(idType==='union_id'?id.startsWith('on_'):id.startsWith('ou_')))return undefined;
  const controller=new AbortController();const abort=()=>controller.abort();
  options.signal.addEventListener('abort',abort,{once:true});
  if(options.signal.aborted)abort();
  const budget=Math.min(3_000,Math.max(1,options.timeoutMs??3_000));
  const timer=setTimeout(abort,budget);
  try{
    if(controller.signal.aborted)return undefined;
    const c=getBotClient(larkAppId);
    const requestSeq=++contactRequestSeq;
    // The SDK's tenant-token await may ignore this signal. Keeping this actual
    // promise (not withTimeout) lets the broker join it on retire/close.
    const res=await larkGet(c,`/open-apis/contact/v3/users/${encodeURIComponent(id)}`,
      {user_id_type:idType},{timeoutMs:budget,signal:controller.signal});
    if(controller.signal.aborted||res?.code!==0)return undefined;
    markContactSuccess(larkAppId,requestSeq);
    const user=res?.data?.user;
    const openId=idType==='open_id'?id:typeof user?.open_id==='string'?user.open_id.trim():'';
    const returnedOpenId=typeof user?.open_id==='string'?user.open_id.trim():openId;
    const unionId=idType==='union_id'?(typeof user?.union_id==='string'?user.union_id.trim():id):undefined;
    const rawEmail=user?.enterprise_email??user?.email;
    const email=typeof rawEmail==='string'&&rawEmail.trim()?rawEmail.trim():undefined;
    const name=typeof user?.name==='string'&&user.name.trim()?user.name.trim():undefined;
    if(!openId.startsWith('ou_')||returnedOpenId!==openId||(idType==='union_id'&&(unionId!==id||!email?.includes('@'))))return undefined;
    // No awaits between the cancellation fence and publication. Failed/cancelled
    // owned queries never modify negative caches or the shared scope breaker.
    if(controller.signal.aborted)return undefined;
    if(unionId)rememberOwnerPositive(`${larkAppId}:${unionId}`,requestSeq);
    if(advanceContactProfileVerdict(`${larkAppId}:${openId}`,requestSeq)){
      recordIdentity(larkAppId,{openId,type:'user',name,email,avatarUrl:profileAvatarUrl(user),contactResolvedAt:Date.now(),source:'contact_api'});
    }
    return {openId,type:'user',name,email,...(unionId?{unionId}:{})};
  }catch{return undefined;}
  finally{clearTimeout(timer);options.signal.removeEventListener('abort',abort);}
}

/**
 * HTTP budget for the strict bot-owner lookup. This runs on the inbound
 * admission path (every recognised team-bot turn), so it must be far tighter
 * than the SDK-wide 15s fallback while still giving a healthy Contact API
 * time to answer.
 */
const STRICT_OWNER_RESOLVE_BUDGET_MS = 3_000;
/**
 * How long a DETERMINISTIC negative (the contact API answered but the person
 * cannot mint an owner: invisible / no open_id / union_id mismatch / no
 * email, or a definitive contact error code) suppresses repeat lookups.
 * Transient failures are never cached. Roster membership already propagates
 * with delay, so a sub-minute staleness bound here does not change when an
 * owner can take effect.
 */
const OWNER_NEGATIVE_CACHE_TTL_MS = 60_000;
/** Bound on remembered negatives. The real key space is app × roster owners
 *  and stays tiny; this only guards an unbounded roster. Mirrors
 *  userProfileCache's cap in client.ts. */
const OWNER_NEGATIVE_CACHE_MAX = 1_000;
const ownerInflightUnions = new Map<string, Promise<VerifiedUnionIdentity | undefined>>();
const ownerNegativeUnions = new Map<string, number>();
/**
 * Latest deterministic owner verdict per app×union. Both legacy and
 * request-owned successes advance this order and remove older negatives;
 * a late negative from an older request cannot overwrite either success.
 */
const ownerVerdictSeqByKey = new Map<string, number>();

export const __testOnly_ownerNegativeCacheSize = (): number => ownerNegativeUnions.size;

function advanceOwnerVerdict(key: string, requestSeq: number): boolean {
  if ((ownerVerdictSeqByKey.get(key) ?? 0) > requestSeq) return false;
  ownerVerdictSeqByKey.set(key, requestSeq);
  return true;
}

function rememberOwnerPositive(key: string, requestSeq: number): void {
  if (!advanceOwnerVerdict(key, requestSeq)) return;
  ownerNegativeUnions.delete(key);
}

function rememberOwnerNegative(key: string, requestSeq: number): void {
  if (!advanceOwnerVerdict(key, requestSeq)) return;
  if (ownerNegativeUnions.size >= OWNER_NEGATIVE_CACHE_MAX) ownerNegativeUnions.clear();
  ownerNegativeUnions.set(key, Date.now());
}

/**
 * Resolve a deployment-configured Owner union_id through the receiving bot app.
 *
 * Admission-path protections (mirroring ensureContactProfile's shape):
 * - a strict wall-clock budget over the WHOLE SDK call, INCLUDING the SDK's
 *   await on tenant-token acquisition — that token POST carries no per-request
 *   timeout, so without this race a cold start / token refresh could add the
 *   SDK-wide 15s default before the business request's own timeout starts;
 * - a per-app scope breaker (99991672, body OR thrown shape) so a bot missing
 *   `contact:user.base:readonly` does not fire a doomed request every turn;
 * - in-flight de-duplication for concurrent turns of the same owner;
 * - a short negative cache for deterministic "cannot mint an owner" answers:
 *   a code-0 unusable payload AND definitive error codes (41050 not-visible /
 *   41012 / 40001 / 99992361), in both body and thrown shapes;
 * - per-union deterministic verdict ordering: a late negative from an older
 *   request cannot override a newer verification or negative conclusion.
 * Successful results are intentionally NOT cached: botOwner is credential
 * material and, like resolveVerifiedUserIdentity, must be read fresh on every
 * turn (a stale email/open_id must never authorize a new credential choice).
 * Transient errors (timeout/network/other API codes) stay retryable.
 */
export async function resolveVerifiedUserIdentityByUnionId(
  larkAppId: string,
  unionId: string,
  requestOwned?:RequestOwnedIdentityQueryOptions,
): Promise<VerifiedUnionIdentity | undefined> {
  if(requestOwned)return fetchRequestOwnedVerifiedIdentity(larkAppId,unionId,'union_id',requestOwned) as Promise<VerifiedUnionIdentity|undefined>;
  if (!unionId.startsWith('on_')) return undefined;
  const key = `${larkAppId}:${unionId}`;
  // Join the current retry before applying an older scope breaker or negative;
  // its code0 may clear that state and verify this caller as well.
  let pending = ownerInflightUnions.get(key);
  if (!pending) {
    if (scopeUnavailable.has(larkAppId)) return undefined;
    const negativeAt = ownerNegativeUnions.get(key);
    if (negativeAt !== undefined) {
      if (Date.now() - negativeAt < OWNER_NEGATIVE_CACHE_TTL_MS) return undefined;
      ownerNegativeUnions.delete(key);
    }
    const attemptToken = ++contactRequestSeq;
    pending = fetchVerifiedUnionIdentity(larkAppId, unionId, key, attemptToken);
    ownerInflightUnions.set(key, pending);
  }
  try {
    // Each waiter races the SAME shared fetch against its own budget, so a
    // stall BEFORE the axios request (token fetch) is covered as well.
    return await withTimeout(pending, STRICT_OWNER_RESOLVE_BUDGET_MS);
  } catch {
    // Budget elapsed: fail closed to undefined. The fetch is NOT cancelled —
    // the SDK token POST takes no abort signal and the business request may be
    // in flight — so it can settle AFTER eviction, potentially after a newer
    // attempt already concluded. Negative writes follow the per-union verdict
    // sequence inside fetchVerifiedUnionIdentity; the shared scope breaker is
    // ordered against code0 successes across the whole app. Its late return
    // value reaches only waiters that all already resolved undefined. Eviction
    // lets the next turn start a fresh attempt.
    return undefined;
  } finally {
    // Identity guard: a caller whose budget expired must not evict a newer
    // attempt that already replaced this map entry.
    if (ownerInflightUnions.get(key) === pending) ownerInflightUnions.delete(key);
  }
}

async function fetchVerifiedUnionIdentity(
  larkAppId: string,
  unionId: string,
  negativeKey: string,
  attemptToken: number,
): Promise<VerifiedUnionIdentity | undefined> {
  try {
    const c = getBotClient(larkAppId);
    // timeoutMs caps the business HTTP request at the transport layer; the
    // caller's withTimeout wraps the whole call and covers token acquisition.
    const res = await larkGet(c, `/open-apis/contact/v3/users/${encodeURIComponent(unionId)}`, {
      user_id_type: 'union_id',
    }, { timeoutMs: STRICT_OWNER_RESOLVE_BUDGET_MS });
    if (res?.code === 0) {
      markContactSuccess(larkAppId, attemptToken);
      const user = res?.data?.user;
      const openId = typeof user?.open_id === 'string' ? user.open_id.trim() : '';
      const returnedUnionId = typeof user?.union_id === 'string' ? user.union_id.trim() : unionId;
      const rawName: unknown = user?.name;
      const rawEmail: unknown = user?.enterprise_email ?? user?.email;
      const name = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : undefined;
      const email = typeof rawEmail === 'string' && rawEmail.trim() ? rawEmail.trim() : undefined;
      const usable = openId.startsWith('ou_')
        && returnedUnionId === unionId
        && !!email && email.includes('@');
      if (!usable) {
        // Deterministic negative: suppress for one TTL instead of hitting the
        // Contact API on every bot turn for a roster row that can never mint.
        // The per-union verdict sequence prevents an older unusable answer
        // from overriding a newer verification.
        rememberOwnerNegative(negativeKey, attemptToken);
        return undefined;
      }
      rememberOwnerPositive(negativeKey, attemptToken);
      if (advanceContactProfileVerdict(`${larkAppId}:${openId}`, attemptToken)) {
        recordIdentity(larkAppId, {
          openId,
          name,
          email,
          avatarUrl: profileAvatarUrl(res.data?.user),
          contactResolvedAt: Date.now(),
          type: 'user',
          source: 'contact_api',
        });
      }
      return { openId, unionId: returnedUnionId, type: 'user', name, email };
    }
    if (res?.code === LARK_CODE_APP_SCOPE_MISSING) {
      tripContactScopeBreaker(larkAppId, attemptToken, 'owner');
      return undefined;
    }
    // Definitive per-owner codes arriving in a non-zero body get the same TTL
    // suppression as a code-0 unusable payload (41050 not-visible / 41012 /
    // 40001 / 99992361). Without this, an owner the app can never see costs a
    // Contact API call on every bot turn.
    if (classifyContactErrorCode(res?.code)) {
      rememberOwnerNegative(negativeKey, attemptToken);
      return undefined;
    }
    // Other API codes may be transient — do not negative-cache, let the next
    // turn retry (fail closed in the meantime).
    logger.debug(
      `[identity] strict union contact lookup for ${unionId.substring(0, 12)} code=${res?.code} msg=${res?.msg ?? ''}`,
    );
    return undefined;
  } catch (err: any) {
    // This SDK is axios-based: non-2xx responses THROW and the business code
    // lives in err.response.data.code. Classify the SAME two shapes here —
    // otherwise neither the scope breaker nor the negative cache ever trips in
    // deployments/gateways where these errors arrive as exceptions.
    const code = getLarkErrorCode(err);
    if (code === LARK_CODE_APP_SCOPE_MISSING) {
      tripContactScopeBreaker(larkAppId, attemptToken, 'owner');
      return undefined;
    }
    if (classifyContactErrorCode(code)) {
      rememberOwnerNegative(negativeKey, attemptToken);
      return undefined;
    }
    logger.debug(
      `[identity] strict contact lookup for ${unionId.substring(0, 12)} failed: ${err?.message ?? err}`,
    );
    return undefined;
  }
}

/**
 * Resolve sender identity for prompt injection.
 *
 * Inputs are taken directly from the Lark event (`sender_id.open_id`,
 * `sender_type` ∈ {user, app, bot}). We normalize Lark's `app`/`bot` to our
 * prompt vocabulary (`bot`), record the sender event in the cache for future
 * lookups, and best-effort resolve the display name. Caller-supplied hints
 * (e.g. a known foreign-bot display name from `bot-openids-${appId}.json`)
 * win over cache.
 *
 * Identity resolution order:
 *   1. hint / cache — free, in-memory.
 *   2. contact API — users only; fills missing name/email and needs
 *      `contact:user.base:readonly` plus `contact:user.email:readonly` for
 *      email. A successful no-email result is negatively cached.
 *   3. message.get(`with_sender_name=true`) — fallback when `messageId` is
 *      supplied and steps 1–2 came up empty. Covers users AND bots, and works
 *      without the contact scope (the server names whoever sent that message).
 *      This is what lets the live-event `<sender>` tag carry a name even when
 *      contact is unavailable / out of visible range / the sender is a bot.
 */
export async function resolveSender(
  larkAppId: string,
  openId: string | undefined,
  senderType: string | undefined,
  hint?: { name?: string; type?: 'user' | 'bot'; messageId?: string },
): Promise<ResolvedSender | undefined> {
  if (!openId) return undefined;

  let type: 'user' | 'bot';
  if (hint?.type) {
    type = hint.type;
  } else if (senderType === 'app' || senderType === 'bot') {
    type = 'bot';
  } else {
    type = 'user';
  }

  recordIdentity(larkAppId, { openId, type, source: 'sender' });

  let identity = getIdentity(larkAppId, openId);
  let name = hint?.name ?? identity?.name;
  if (type === 'user' && (!name || !identity?.contactResolvedAt)) {
    // Call even when a mention already supplied name if this cache record has
    // never been contact-enriched: old name-only caches must get one chance to
    // learn email.
    await ensureContactProfile(larkAppId, openId);
    identity = getIdentity(larkAppId, openId);
    name ??= identity?.name;
  }
  // Last-resort fallback: server-side sender_name via message.get. Covers the
  // gap the contact API can't (bots, missing scope, out-of-range users) but
  // only when the caller knows which message this sender is attached to.
  if (!name && hint?.messageId) {
    name = await resolveNameViaMessage(larkAppId, openId, hint.messageId, type);
  }
  const email = type === 'user' ? identity?.email : undefined;
  return { openId, type, name, email };
}
