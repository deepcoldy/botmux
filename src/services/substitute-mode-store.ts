import { getBot, type SubstituteModeConfig, type SubstituteTarget } from '../bot-registry.js';
import { rmwBotEntry } from './config-store.js';
import { normalizeSubstituteMode, replaceSubstituteModeRawBlock } from './substitute-mode-normalize.js';
import { isValidPluginId } from '../core/plugins/ids.js';
import { OWNER_SEND_SIGNATURE_MAX, normalizeOwnerSendSignature } from '../core/owner-send-signature.js';
import { substituteReadOnlySupportReason } from '../core/substitute-mode-policy.js';
import { LARK_UNION_ID_PATTERN } from './trigger-types.js';

export { normalizeSubstituteMode };

export function getBotSubstituteMode(larkAppId: string): SubstituteModeConfig | undefined {
  try {
    return getBot(larkAppId).config.substituteMode;
  } catch {
    return undefined;
  }
}

function supportsPublicConversation(config: {
  cliId?: unknown; provider?: unknown; brand?: unknown; apiOnly?: unknown;
}): boolean {
  return config.cliId === 'codex-app' && !config.apiOnly && config.brand !== 'lark'
    && (config.provider === undefined || config.provider === 'lark' || config.provider === 'feishu');
}

export async function updateBotSubstituteMode(
  larkAppId: string,
  raw: unknown,
): Promise<{ ok: true; substituteMode: SubstituteModeConfig | null } | { ok: false; reason: string }> {
  let bot;
  try { bot = getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }
  const rec = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const chats = Array.isArray(rec.chats)
    ? [...new Set(rec.chats.map(String).map(s => s.trim()).filter(Boolean))]
    : [];
  const excludedChats = Array.isArray(rec.excludedChats)
    ? [...new Set(rec.excludedChats.map(String).map(s => s.trim()).filter(Boolean))]
    : [];
  const normalized = normalizeSubstituteMode({
    ...rec,
    chats: chats.length ? chats : undefined,
    excludedChats: excludedChats.length ? excludedChats : undefined,
  });
  if (rec.enabled === true && (!Array.isArray(rec.targets) || rec.targets.length === 0 || !normalized)) {
    return { ok: false, reason: 'targets_required' };
  }
  if (normalized?.readOnlyTools) {
    const unsupported = substituteReadOnlySupportReason(bot.config);
    if (unsupported) return { ok: false, reason: `read_only_${unsupported}` };
  }
  if (rec.ownerSendSignature !== undefined && typeof rec.ownerSendSignature !== 'string') {
    return { ok: false, reason: 'invalid_owner_send_signature' };
  }
  if (typeof rec.ownerSendSignature === 'string'
    && normalizeOwnerSendSignature(rec.ownerSendSignature).length > OWNER_SEND_SIGNATURE_MAX) {
    return { ok: false, reason: 'owner_send_signature_too_long' };
  }

  // 意图判定插件选择：缺省/空串表示不接插件（清回默认）；非空必须通过与
  // bots.json 解析同一道 isValidPluginId 校验，拒绝伪造 id 落盘。
  const intentPlugin = typeof rec.substituteIntentPlugin === 'string' ? rec.substituteIntentPlugin.trim() : undefined;
  if (intentPlugin !== undefined && intentPlugin !== '' && !isValidPluginId(intentPlugin)) {
    return { ok: false, reason: 'invalid_substitute_intent_plugin' };
  }
  const topicSessions = rec.substituteTopicSessions;
  const steer = rec.codexAppSubstituteSteer;
  const mixedSteer = rec.codexAppMixedSubstituteSteer;
  const publicConversation = rec.codexAppPublicConversation;
  if (publicConversation !== undefined && typeof publicConversation !== 'boolean') {
    return { ok: false, reason: 'invalid_public_conversation' };
  }

  const canGrantAtRequest = supportsPublicConversation(bot.config);
  let committedConsent: boolean | undefined;
  const r = await rmwBotEntry<SubstituteModeConfig | null>(larkAppId, (entry) => {
    // Legacy owner fields are read-only on the Dashboard route. Preserve the
    // latest values from the locked raw block when the request omits them, so a
    // stale editor cannot resurrect an identity already removed by migration.
    // Explicit values retain the store API's historical cleanup semantics.
    const current = entry.substituteMode;
    const lockedNormalized = normalized ? { ...normalized } : undefined;
    if (current && lockedNormalized) {
      if (rec.replyAsOwner === undefined && current.replyAsOwner === true) lockedNormalized.replyAsOwner = true;
      if (rec.readOnlyTools === undefined && current.readOnlyTools === true) lockedNormalized.readOnlyTools = true;
      if (rec.ownerSendSignature === undefined && typeof current.ownerSendSignature === 'string') {
        lockedNormalized.ownerSendSignature = current.ownerSendSignature;
      }
    }
    // Rebuild from the latest raw block under the file lock: current/retired
    // fields are replaced, while fields owned by a future version survive.
    const next = replaceSubstituteModeRawBlock(current, lockedNormalized);
    if (next) entry.substituteMode = next as unknown as SubstituteModeConfig;
    else delete entry.substituteMode;
    if (intentPlugin !== undefined) {
      if (intentPlugin === '') delete entry.substituteIntentPlugin;
      else entry.substituteIntentPlugin = intentPlugin;
    }
    if (steer === true) entry.codexAppSubstituteSteer = true;
    else if (steer === false) delete entry.codexAppSubstituteSteer;
    if (mixedSteer === true) entry.codexAppMixedSubstituteSteer = true;
    else if (mixedSteer === false) delete entry.codexAppMixedSubstituteSteer;
    if (typeof publicConversation === 'boolean') {
      // A stale editor must not preauthorize a later CLI or platform switch.
      committedConsent = publicConversation && canGrantAtRequest && supportsPublicConversation(entry)
        && supportsPublicConversation(getBot(larkAppId).config);
      if (committedConsent) entry.codexAppPublicConversation = true;
      else delete entry.codexAppPublicConversation;
    }
    if (topicSessions !== undefined) {
      // 只持久化显式 true；false/其它值清掉，保持「等于默认值不写盘」。
      if (topicSessions === true) entry.substituteTopicSessions = true;
      else delete entry.substituteTopicSessions;
    }
    return { write: true, result: lockedNormalized ?? null };
  }, {
    // Publish consent at rename, in commit order. A re-registration during I/O
    // may have replaced bot, and the coordinator can still fail after rename.
    onCommitted: () => {
      if (committedConsent !== undefined) {
        const current = getBot(larkAppId).config;
        current.codexAppPublicConversation = committedConsent && supportsPublicConversation(current);
      }
    },
  });
  if (!r.ok) return { ok: false, reason: r.reason };
  bot.config.substituteMode = r.result ?? undefined;
  if (intentPlugin !== undefined) bot.config.substituteIntentPlugin = intentPlugin || undefined;
  if (topicSessions !== undefined) bot.config.substituteTopicSessions = topicSessions === true ? true : undefined;
  if (typeof steer === 'boolean') bot.config.codexAppSubstituteSteer = steer;
  if (typeof mixedSteer === 'boolean') bot.config.codexAppMixedSubstituteSteer = mixedSteer;
  return { ok: true, substituteMode: r.result };
}

// ── target resolution (email / union_id → open_id + display name) ────────────

/** A single line's resolution outcome, surfaced back to the dashboard so the UI
 *  can render ✓ name / ✗ input chips. */
export interface SubstituteTargetResolution {
  /** What the user typed (email / ou_ / on_ / u_ — trimmed). */
  input: string;
  ok: boolean;
  appId?: string;
  openId?: string;
  /** Returned only from the same target-Bot profile lookup as openId. */
  unionId?: string;
  name?: string;
  avatarUrl?: string;
  /** Machine-readable failure reason when ok=false. */
  reason?: 'cross_app_open_id' | 'not_visible' | 'resolve_failed' | 'unresolvable' | 'ambiguous';
}

export interface SubstituteIdentitySearchCandidate {
  openId: string;
  name?: string;
  email?: string;
  avatarUrl?: string;
}

/** Injected Lark resolvers (real impls live in `im/lark/client`; tests mock). */
export interface SubstituteResolveDeps {
  /** Resolve a mixed list of `ou_*` / `on_*` / email strings → open_ids, with a
   *  `raw → open_id` map (matches `resolveAllowedUsersWithMap`). `errored`
   *  reports a transient failure during resolution (real impl swallows API
   *  errors internally, so a thrown rejection alone can't signal this). */
  resolveRaw: (larkAppId: string, raw: string[]) => Promise<{ resolved: string[]; map: Map<string, string>; errored?: boolean }>;
  /** open_id → profile lookup with per-cause definitive/transient distinction
   *  (matches `getUserProfileStrict`): 'cross_app' = belongs to another app;
   *  'not_visible' = outside this app's contact visibility scope; 'invalid_id'
   *  = no such user / malformed; 'error' = transient, retry may succeed. */
  getProfile: (larkAppId: string, openId: string) => Promise<
    | { status: 'ok'; profile: { name: string; avatarUrl?: string; unionId?: string } }
    | { status: 'cross_app' }
    | { status: 'not_visible' }
    | { status: 'invalid_id' }
    | { status: 'error' }
  >;
  /** Local per-app identity/recent-contact search for a name-only keyword.
   *  Implementations must not perform a tenant-wide contact search. */
  searchByKeyword?: (
    larkAppId: string,
    keyword: string,
  ) => Array<string | SubstituteIdentitySearchCandidate>
    | Promise<Array<string | SubstituteIdentitySearchCandidate>>;
}

type RawTarget = { appId?: unknown; openId?: string; userId?: string; unionId?: string; email?: string; name?: string };

/**
 * Resolve dashboard-submitted targets into runtime-matchable ones: every
 * email / union_id gets turned into an app-scoped open_id (bounded by the bot's
 * 通讯录可见范围) and every resolved person gets a fresh display name. Entries that
 * can't be resolved are dropped from the stored targets but reported back with
 * `ok:false` so the UI can flag them.
 *
 * A tenant `userId` (no openId) can't be resolved to a name here, so it is
 * passed through untouched (rare hand-authored / back-compat path).
 */
export async function resolveSubstituteTargets(
  larkAppId: string,
  rawTargets: unknown,
  deps: SubstituteResolveDeps,
): Promise<{ targets: SubstituteTarget[]; resolution: SubstituteTargetResolution[]; invalidAppId: boolean }> {
  const list: RawTarget[] = Array.isArray(rawTargets)
    ? rawTargets.filter((t): t is RawTarget => !!t && typeof t === 'object' && !Array.isArray(t))
    : [];

  // The single identifier we resolve per target, preferring the most stable id.
  // `name` is an input only when no identifier field is present; on every other
  // target it remains the display hint it was before name-keyword resolution.
  const inputs = list.map(t => {
    const nameSearch = t.appId === undefined && t.openId === undefined && t.unionId === undefined
      && t.email === undefined && t.userId === undefined && typeof t.name === 'string';
    return {
      t,
      nameSearch,
      raw: String(t.appId ?? t.openId ?? t.unionId ?? t.email ?? t.userId ?? (nameSearch ? t.name : '') ?? '').trim(),
    };
  });

  const rawList = inputs.filter(i => !i.nameSearch && i.t.appId === undefined).map(i => i.raw).filter(Boolean);
  let map = new Map<string, string>();
  let resolveErrored = false;
  if (rawList.length) {
    try {
      const r = await deps.resolveRaw(larkAppId, rawList);
      map = r.map;
      resolveErrored = r.errored === true;
    } catch { resolveErrored = true; map = new Map(); }
  }

  const targets: SubstituteTarget[] = [];
  const resolution: SubstituteTargetResolution[] = [];
  const seen = new Set<string>();
  let invalidAppId = false;

  for (const { t, raw, nameSearch } of inputs) {
    if (!raw && t.appId === undefined) continue;
    if (t.appId !== undefined) {
      const appId = raw.toLowerCase();
      if (typeof t.appId !== 'string' || !/^cli_[a-z0-9]+$/.test(appId)) {
        invalidAppId = true;
        resolution.push({ input: raw, ok: false, reason: 'unresolvable' });
        continue;
      }
      resolution.push({ input: raw, ok: true, appId, name: t.name });
      if (!seen.has(appId)) {
        seen.add(appId);
        targets.push({ appId, ...(t.name ? { name: t.name } : {}) });
      }
      continue;
    }
    if (nameSearch) {
      let found: Array<string | SubstituteIdentitySearchCandidate>;
      try {
        found = await deps.searchByKeyword?.(larkAppId, raw) ?? [];
      } catch {
        resolution.push({ input: raw, ok: false, reason: 'resolve_failed' });
        continue;
      }
      const matches = new Map<string, SubstituteIdentitySearchCandidate>();
      for (const candidate of found) {
        const record = typeof candidate === 'string' ? { openId: candidate } : candidate;
        if (!record || typeof record.openId !== 'string') continue;
        const openId = record.openId.trim();
        if (openId && !matches.has(openId)) matches.set(openId, { ...record, openId });
      }
      if (matches.size !== 1) {
        resolution.push({ input: raw, ok: false, reason: matches.size === 0 ? 'unresolvable' : 'ambiguous' });
        continue;
      }
      const match = [...matches.values()][0]!;
      const name = typeof match.name === 'string' && match.name.trim() ? match.name.trim() : undefined;
      const avatarUrl = typeof match.avatarUrl === 'string' && match.avatarUrl.trim()
        ? match.avatarUrl.trim()
        : undefined;
      const openId = match.openId;
      resolution.push({ input: raw, ok: true, openId, name, avatarUrl });
      if (seen.has(openId)) continue;
      seen.add(openId);
      const out: SubstituteTarget = { openId };
      if (name) out.name = name;
      if (avatarUrl) out.avatarUrl = avatarUrl;
      targets.push(out);
      continue;
    }
    const isRawOpenId = !!t.openId;
    const openId = map.get(raw) ?? (t.openId && map.has(t.openId) ? map.get(t.openId) : undefined);

    if (openId) {
      let name = t.name;
      let avatarUrl: string | undefined;
      let unionId: string | undefined;
      // Per-cause lookup: definitive failures keep their reason (跨应用 ≠
      // 通讯录不可见 ≠ 无效 id)，'error' is transient (network / rate limit)
      // and must not masquerade as any definitive cause or the user gets told
      // to discard a perfectly valid target.
      const lookup = await deps.getProfile(larkAppId, openId)
        .catch(() => ({ status: 'error' as const }));
      if (lookup.status === 'ok' && lookup.profile.name) {
        name = lookup.profile.name;
        avatarUrl = lookup.profile.avatarUrl;
        const candidate = lookup.profile.unionId?.trim();
        if (candidate && LARK_UNION_ID_PATTERN.test(candidate)) unionId = candidate;
      } else if (isRawOpenId) {
        // A hand-typed open_id must be reachable by this app to be matchable at
        // runtime. Email/union_id resolved open_ids are already app-scoped, so a
        // failed profile lookup is not fatal for them.
        const reason = lookup.status === 'cross_app' ? 'cross_app_open_id'
          : lookup.status === 'not_visible' ? 'not_visible'
          : lookup.status === 'invalid_id' ? 'unresolvable'
          : 'resolve_failed';
        resolution.push({ input: raw, ok: false, reason });
        continue;
      }
      resolution.push({ input: raw, ok: true, openId, ...(unionId ? { unionId } : {}), name, avatarUrl });
      if (seen.has(openId)) continue; // dedupe duplicate people, keep both chips
      seen.add(openId);
      const out: SubstituteTarget = { openId };
      if (name) out.name = name;
      if (avatarUrl) out.avatarUrl = avatarUrl;
      if (t.email) out.email = t.email;
      targets.push(out);
    } else if (t.userId) {
      // tenant user_id passthrough — not resolvable to a name here.
      resolution.push({ input: raw, ok: true, name: t.name });
      const out: SubstituteTarget = { userId: t.userId };
      if (t.name) out.name = t.name;
      if (t.email) out.email = t.email;
      targets.push(out);
    } else {
      resolution.push({ input: raw, ok: false, reason: resolveErrored ? 'resolve_failed' : 'unresolvable' });
    }
  }

  return { targets, resolution, invalidAppId };
}
