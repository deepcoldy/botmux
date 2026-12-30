import type { SubstituteModeConfig, SubstituteTarget } from '../bot-registry.js';
import { normalizeOwnerSendSignature, OWNER_SEND_SIGNATURE_MAX } from '../core/owner-send-signature.js';

/**
 * Pure normalizer for a raw substituteMode object (from bots.json OR a dashboard
 * PUT body) into a `SubstituteModeConfig`. Shared by `bot-registry` (load path)
 * and `substitute-mode-store` (write path) so the two never drift.
 *
 * Rules:
 *  - Each target keeps openId / userId / unionId / email / name; a target with
 *    none of those is dropped.
 *  - `email` rides along as a label but never matches at runtime (mentions carry
 *    openId/userId/unionId, not email) — it is resolved to an openId at save
 *    time by `resolveSubstituteTargets`, so a persisted email-only target only
 *    happens for an entry that failed resolution.
 *  - ENABLING requires at least one matchable id (openId/userId/unionId);
 *    otherwise the ON state would be silently dead → return undefined so the
 *    caller can reject it.
 *  - A DISABLED config still persists its target list (as long as it has ≥1
 *    target), so the dashboard toggle can flip on/off without re-entering
 *    everyone. Only an empty disabled config collapses to undefined (delete).
 *  - `chats` (allow-list) and `excludedChats` (block-list) are each trimmed,
 *    de-duplicated, and dropped when empty. They persist on a disabled config
 *    the same way targets do.
 */
export function normalizeSubstituteMode(
  raw: unknown,
  onInvalidAppId?: (value: unknown) => void,
): SubstituteModeConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const targets = Array.isArray(rec.targets)
    ? rec.targets.flatMap((item): SubstituteTarget[] => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
        const src = item as Record<string, unknown>;
        const target: SubstituteTarget = {};
        if (src.appId !== undefined) {
          // Feishu reports App IDs in lowercase only.
          const appId = typeof src.appId === 'string' ? src.appId.trim().toLowerCase() : '';
          if (!/^cli_[a-z0-9]+$/.test(appId)) {
            onInvalidAppId?.(src.appId);
            return [];
          }
          // App ID is the sole matching identity; never retain a stale resolved person/bot id.
          target.appId = appId;
          if (typeof src.name === 'string' && src.name.trim()) target.name = src.name.trim();
          return [target];
        }
        if (typeof src.openId === 'string' && src.openId.trim()) target.openId = src.openId.trim();
        if (typeof src.userId === 'string' && src.userId.trim()) target.userId = src.userId.trim();
        if (typeof src.unionId === 'string' && src.unionId.trim()) target.unionId = src.unionId.trim();
        if (typeof src.email === 'string' && src.email.trim()) target.email = src.email.trim();
        if (typeof src.name === 'string' && src.name.trim()) target.name = src.name.trim();
        if (typeof src.avatarUrl === 'string' && src.avatarUrl.trim()) target.avatarUrl = src.avatarUrl.trim();
        return target.openId || target.userId || target.unionId || target.email ? [target] : [];
      })
    : [];
  if (targets.length === 0) return undefined;
  const enabled = rec.enabled === true;
  const hasMatchableTarget = targets.some(t => t.appId || t.openId || t.userId || t.unionId);
  // Enabling with no matchable id is a dead ON state — reject (undefined).
  if (enabled && !hasMatchableTarget) return undefined;
  const chats = Array.isArray(rec.chats)
    ? [...new Set(rec.chats.map(String).map(s => s.trim()).filter(Boolean))]
    : [];
  const excludedChats = Array.isArray(rec.excludedChats)
    ? [...new Set(rec.excludedChats.map(String).map(s => s.trim()).filter(Boolean))]
    : [];
  const out: SubstituteModeConfig = {
    enabled,
    targets,
    disclosure: rec.disclosure === 'none' ? 'none' : 'prefix',
  };
  if (rec.ignoreMentionsBetweenTargets === true) out.ignoreMentionsBetweenTargets = true;
  if (Array.isArray(rec.ignoredSenderOpenIds)) {
    const ids = rec.ignoredSenderOpenIds.filter((id): id is string => typeof id === 'string')
      .map(id => id.trim()).filter(id => id.startsWith('ou_'));
    if (ids.length) out.ignoredSenderOpenIds = [...new Set(ids)];
  }
  if (chats.length) out.chats = chats;
  if (excludedChats.length) out.excludedChats = excludedChats;
  const keywords = Array.isArray(rec.keywords)
    ? [...new Map(rec.keywords
        .filter((value): value is string => typeof value === 'string')
        .map(value => value.trim()).filter(Boolean)
        .map(value => [value.toLowerCase(), value])).values()]
    : [];
  if (keywords.length) out.keywords = keywords;
  const replyMode = rec.replyMode === 'quote' ? 'quote' : 'thread';
  if (replyMode === 'quote') out.replyMode = 'quote';
  if (rec.disableControlCard === true) out.disableControlCard = true;
  if (rec.replyAsOwner === true) out.replyAsOwner = true;
  if (rec.readOnlyTools === true) out.readOnlyTools = true;
  if (typeof rec.ownerSendSignature === 'string') {
    const signature = normalizeOwnerSendSignature(rec.ownerSendSignature);
    if (signature && signature.length <= OWNER_SEND_SIGNATURE_MAX) out.ownerSendSignature = signature;
  }
  return out;
}

const SUBSTITUTE_MODE_OWNED_KEYS = [
  'enabled', 'targets', 'disclosure', 'ignoreMentionsBetweenTargets',
  'ignoredSenderOpenIds', 'chats', 'excludedChats', 'keywords', 'replyMode',
  'disableControlCard', 'replyAsOwner', 'readOnlyTools', 'ownerSendSignature',
] as const;
const SUBSTITUTE_MODE_RETIRED_KEYS = ['topicGroups', 'topicActiveSessionTrigger'] as const;

/** Strip only the explicitly retired per-Bot topic switches. */
export function stripRetiredSubstituteModeFields<T extends Record<string, unknown>>(raw: T): T {
  const next = { ...raw };
  for (const key of SUBSTITUTE_MODE_RETIRED_KEYS) delete next[key];
  return next;
}

/** Replace every currently owned value inside the latest locked raw block while
 * preserving future keys. Retired keys are deleted rather than mistaken for
 * future fields. Returning undefined removes an otherwise empty block. */
export function replaceSubstituteModeRawBlock(
  raw: unknown,
  normalized: SubstituteModeConfig | undefined,
): Record<string, unknown> | undefined {
  const next = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? { ...raw as Record<string, unknown> }
    : {};
  for (const key of SUBSTITUTE_MODE_OWNED_KEYS) delete next[key];
  for (const key of SUBSTITUTE_MODE_RETIRED_KEYS) delete next[key];
  if (normalized) Object.assign(next, normalized);
  return Object.keys(next).length ? next : undefined;
}
