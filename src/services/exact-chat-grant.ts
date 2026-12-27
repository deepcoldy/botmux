/**
 * Scriptable, least-privilege exact chat grants (talk-only).
 *
 * This service intentionally writes only `chatGrants[chatId]`. It never writes
 * `allowedUsers`, `allowedChatGroups`, global grants, team trust, or any
 * operate-capable identity store. A subject must currently be in the chat as
 * seen by the receiver app: bots per Feishu's live `/members/bots` result,
 * people per the live chat member list (`/members`, which never lists bots).
 * Every lookup a subject depends on fails closed; the long-lived observed-bot
 * fallback is suitable for discovery, not authorization.
 */
import { getBot, getBotOpenId, getOwnerOpenId } from '../bot-registry.js';
import {
  ChatMemberListTooLargeError,
  findCurrentChatUserMembers,
  listCurrentChatBotMembers,
  resolveCurrentChatBotOpenIdsByLarkAppIds,
  type CurrentChatBotAppMapping,
  type CurrentChatBotAppResolution,
  type CurrentChatBotMember,
} from '../im/lark/client.js';
import { addChatGrant, chatQuotaKey, getGrantExpiresAt, removeChatGrant } from './grant-store.js';

export type ExactChatGrantOperation = 'grant' | 'revoke' | 'readback';

export interface ExactChatGrantInput {
  operation: unknown;
  receiverLarkAppId: string;
  chatId: unknown;
  subjectOpenIds: unknown;
  /** Optional per-subject message quota (already normalized to a positive integer). */
  quota?: unknown;
  /** Optional relative validity window in ms (already normalized to a positive
   * integer); converted server-side to an absolute expiresAt. */
  durationMs?: unknown;
}

export interface ExactChatGrantByLarkAppIdsInput {
  operation: unknown;
  receiverLarkAppId: string;
  chatId: unknown;
  subjectLarkAppIds: unknown;
  quota?: unknown;
  durationMs?: unknown;
}

export type ExactChatGrantRequestInput = ExactChatGrantInput | ExactChatGrantByLarkAppIdsInput;

export interface ExactChatGrantQuota {
  limit: number;
  used: number;
}

export interface ExactChatGrantItem {
  openId: string;
  quota?: ExactChatGrantQuota;
  expiresAt?: number;
}

export interface ExactChatGrantSubjectResult {
  subjectOpenId: string;
  chatGrantActive: boolean;
  changed: boolean;
  grantsTalk: boolean;
  grantsOperate: false;
  quota?: ExactChatGrantQuota;
  expiresAt?: number;
}

export interface ExactChatGrantSuccess {
  ok: true;
  operation: ExactChatGrantOperation | 'resolve';
  permissionSource: 'chatGrant';
  talkOnly: true;
  receiverLarkAppId: string;
  chatId: string;
  grantsTalk: boolean;
  grantsOperate: false;
  subjects: ExactChatGrantSubjectResult[];
  subjectMappings?: CurrentChatBotAppMapping[];
}

export interface ExactChatGrantFailure {
  ok: false;
  status: number;
  error: string;
  message: string;
  invalidSubjectOpenIds?: string[];
  invalidSubjectLarkAppIds?: string[];
  partial?: ExactChatGrantSubjectResult[];
}

type GrantMutationResult =
  | { ok: true; created: boolean }
  | { ok: false; reason: string };
type RevokeMutationResult =
  | { ok: true; removed: boolean }
  | { ok: false; reason: string };

export interface ExactChatGrantDeps {
  getOwnerOpenId(larkAppId: string): string | undefined;
  getReceiverBotOpenId(larkAppId: string): string | undefined;
  listCurrentChatBotMembers(larkAppId: string, chatId: string): Promise<CurrentChatBotMember[]>;
  /**
   * Which of `openIds` are current human members per the receiver's live chat
   * member list. Must throw instead of answering from an incomplete list — a
   * partial list would make a member look absent (a wrong "not in chat");
   * throw {@link ChatMemberListTooLargeError} when the list is too long to
   * read to the end.
   */
  findCurrentChatUserMembers(larkAppId: string, chatId: string, openIds: string[]): Promise<Iterable<string>>;
  resolveCurrentChatBotOpenIdsByLarkAppIds(
    receiverLarkAppId: string,
    chatId: string,
    subjectLarkAppIds: string[],
  ): Promise<CurrentChatBotAppResolution>;
  addChatGrant(
    larkAppId: string,
    chatId: string,
    openId: string,
    quota?: number,
    expiresAt?: number,
  ): Promise<GrantMutationResult>;
  removeChatGrant(larkAppId: string, chatId: string, openId: string): Promise<RevokeMutationResult>;
  listGrantedOpenIds(larkAppId: string, chatId: string): string[];
  /** Optional enriched reader returning active chat grants with quota/expiry metadata. */
  listActiveChatGrants?(larkAppId: string, chatId: string): ExactChatGrantItem[];
}

function readActiveChatGrants(larkAppId: string, chatId: string): ExactChatGrantItem[] {
  const now = Date.now();
  const bot = getBot(larkAppId);
  const ids = bot.config.chatGrants?.[chatId] ?? [];
  const quotaState = bot.config.quotaState ?? {};
  const out: ExactChatGrantItem[] = [];
  // A quiet member's expired row may remain until the next sweep. Readback
  // reports its present state without removing the operator's stored grant.
  for (const openId of ids) {
    const key = chatQuotaKey(chatId, openId);
    const expiresAt = getGrantExpiresAt(larkAppId, key);
    if (expiresAt !== undefined && expiresAt <= now) continue;
    const quotaRec = quotaState[key];
    const quota = quotaRec
      && typeof quotaRec.limit === 'number' && Number.isFinite(quotaRec.limit) && quotaRec.limit > 0
      && typeof quotaRec.used === 'number' && Number.isFinite(quotaRec.used) && quotaRec.used >= 0
      ? { limit: quotaRec.limit, used: quotaRec.used }
      : undefined;
    out.push({
      openId,
      ...(quota ? { quota } : {}),
      ...(expiresAt !== undefined && Number.isFinite(expiresAt) ? { expiresAt } : {}),
    });
  }
  return out;
}

const defaultDeps: ExactChatGrantDeps = {
  getOwnerOpenId,
  getReceiverBotOpenId: getBotOpenId,
  listCurrentChatBotMembers,
  // Resolved at call time: a grant may never touch the member list (bot-only
  // batches), so loading this module must not depend on that export.
  findCurrentChatUserMembers: (larkAppId, chatId, openIds) => findCurrentChatUserMembers(larkAppId, chatId, openIds),
  resolveCurrentChatBotOpenIdsByLarkAppIds,
  addChatGrant,
  removeChatGrant,
  listGrantedOpenIds: (larkAppId, chatId) => readActiveChatGrants(larkAppId, chatId).map(item => item.openId),
  listActiveChatGrants: readActiveChatGrants,
};

const CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{1,128}$/;
const OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{1,128}$/;
const LARK_APP_ID_RE = /^cli_[A-Za-z0-9_-]{1,128}$/;
export const MAX_EXACT_CHAT_GRANT_SUBJECTS = 50;

function failure(
  status: number,
  error: string,
  message: string,
  extra?: Pick<ExactChatGrantFailure, 'invalidSubjectOpenIds' | 'invalidSubjectLarkAppIds' | 'partial'>,
): ExactChatGrantFailure {
  return { ok: false, status, error, message, ...extra };
}

function normalizeSubjectLarkAppIds(raw: unknown): { ok: true; value: string[] } | ExactChatGrantFailure {
  if (!Array.isArray(raw) || !raw.every(value => typeof value === 'string')) {
    return failure(
      400,
      'subject_lark_app_ids_required',
      'subjectLarkAppIds must be an array of stable cli_ app ids',
    );
  }
  if (raw.length > MAX_EXACT_CHAT_GRANT_SUBJECTS) {
    return failure(
      400,
      'too_many_subject_lark_app_ids',
      `At most ${MAX_EXACT_CHAT_GRANT_SUBJECTS} subjects may be submitted at once`,
    );
  }
  const trimmed = raw.map(value => (value as string).trim());
  const invalid = trimmed.filter(value => !LARK_APP_ID_RE.test(value));
  if (invalid.length > 0) {
    return failure(400, 'invalid_subject_lark_app_id', 'Every subject must be a valid cli_ app id', {
      invalidSubjectLarkAppIds: [...new Set(invalid)],
    });
  }
  return { ok: true, value: [...new Set(trimmed)] };
}

function normalizeSubjects(raw: unknown): { ok: true; value: string[] } | ExactChatGrantFailure {
  if (!Array.isArray(raw) || !raw.every(value => typeof value === 'string')) {
    return failure(400, 'subject_open_ids_required', 'subjectOpenIds must be an array of open_id strings');
  }
  if (raw.length > MAX_EXACT_CHAT_GRANT_SUBJECTS) {
    return failure(
      400,
      'too_many_subject_open_ids',
      `At most ${MAX_EXACT_CHAT_GRANT_SUBJECTS} subjects may be submitted at once`,
    );
  }
  const trimmed = raw.map(value => (value as string).trim());
  const invalid = trimmed.filter(value => !OPEN_ID_RE.test(value));
  if (invalid.length > 0) {
    return failure(400, 'invalid_subject_open_id', 'Every subject must be a valid ou_ open_id', {
      invalidSubjectOpenIds: [...new Set(invalid)],
    });
  }
  return { ok: true, value: [...new Set(trimmed)] };
}

/** `bots`: the caller already knows every subject is a bot (stable app ids). */
type SubjectScope = 'any' | 'bots';

/**
 * Check every subject against the receiver app's live view of the chat.
 * Returns undefined when all subjects are current members, else the failure.
 *
 * open_ids carry no bot/person marker, so a subject counts as a member when it
 * is in the live bot list or in the live human member list. Bots are checked
 * first, and subjects already known to be bots (scope `bots`, the scripted
 * bot-to-bot path) are checked against the bot list only — exactly as before
 * people could be granted. A failed bot lookup is not final by itself — people
 * confirmed by the member list still pass — but any subject that neither list
 * confirms is then unknown, not absent, and the batch fails closed as
 * unavailable rather than reporting a false "not in chat".
 */
async function verifyCurrentChatMembership(
  receiverLarkAppId: string,
  chatId: string,
  subjectOpenIds: string[],
  scope: SubjectScope,
  deps: ExactChatGrantDeps,
): Promise<ExactChatGrantFailure | undefined> {
  let unconfirmed = subjectOpenIds;
  let botLookupError: string | undefined;
  try {
    const bots = new Set(
      (await deps.listCurrentChatBotMembers(receiverLarkAppId, chatId)).map(member => member.openId),
    );
    unconfirmed = unconfirmed.filter(openId => !bots.has(openId));
  } catch (err: any) {
    botLookupError = err?.message ?? 'Feishu live bot membership lookup failed';
  }
  if (scope === 'bots') {
    if (botLookupError !== undefined) return failure(502, 'live_membership_unavailable', botLookupError);
    if (unconfirmed.length === 0) return undefined;
    return failure(
      409,
      'subject_not_current_chat_bot',
      'Every subject must appear in the receiver-scoped live /members/bots result',
      { invalidSubjectOpenIds: unconfirmed },
    );
  }
  if (unconfirmed.length === 0) return undefined;

  let people: Set<string>;
  try {
    people = new Set(await deps.findCurrentChatUserMembers(receiverLarkAppId, chatId, unconfirmed));
  } catch (err: any) {
    // A failed bot lookup sent bots here too, and the member list never lists
    // bots: "too large" would then hide the real, retryable cause.
    if (err instanceof ChatMemberListTooLargeError && botLookupError === undefined) {
      return failure(422, 'live_membership_too_large', err.message);
    }
    if (botLookupError !== undefined) return failure(502, 'live_membership_unavailable', botLookupError);
    return failure(
      502,
      'live_membership_unavailable',
      err?.message ?? 'Feishu live chat member lookup failed',
    );
  }
  const missing = unconfirmed.filter(openId => !people.has(openId));
  if (missing.length === 0) return undefined;
  if (botLookupError !== undefined) {
    return failure(502, 'live_membership_unavailable', botLookupError);
  }
  return failure(
    409,
    'subject_not_current_chat_member',
    'Every subject must currently be in the chat (bots per the receiver-scoped live /members/bots '
      + 'result, people per the live chat member list)',
    { invalidSubjectOpenIds: missing },
  );
}

/**
 * Validate and apply one exact chat-grant batch. For grants, every target is
 * validated against one live membership snapshot before the first mutation,
 * so a bad or stale subject cannot produce a partially-authorized batch.
 */
export async function applyExactChatGrant(
  input: ExactChatGrantInput,
  deps: ExactChatGrantDeps = defaultDeps,
): Promise<ExactChatGrantSuccess | ExactChatGrantFailure> {
  return applyExactChatGrantInScope(input, 'any', deps);
}

async function applyExactChatGrantInScope(
  input: ExactChatGrantInput,
  scope: SubjectScope,
  deps: ExactChatGrantDeps,
): Promise<ExactChatGrantSuccess | ExactChatGrantFailure> {
  if (input.operation !== 'grant' && input.operation !== 'revoke' && input.operation !== 'readback') {
    return failure(400, 'invalid_operation', 'operation must be grant, revoke, or readback');
  }
  const operation = input.operation;
  if (typeof input.chatId !== 'string' || !CHAT_ID_RE.test(input.chatId)) {
    return failure(400, 'invalid_chat_id', 'chatId must be a valid oc_ chat id');
  }
  const chatId = input.chatId;
  const normalized = normalizeSubjects(input.subjectOpenIds);
  if (!normalized.ok) return normalized;
  const subjectOpenIds = normalized.value;
  if (subjectOpenIds.length === 0) {
    return failure(400, 'subject_open_ids_required', 'At least one subjectOpenId is required');
  }
  if (operation === 'grant' && !deps.getOwnerOpenId(input.receiverLarkAppId)) {
    return failure(422, 'receiver_owner_missing', 'Receiver bot has no resolved owner');
  }
  const receiverBotOpenId = deps.getReceiverBotOpenId(input.receiverLarkAppId);
  if (operation === 'grant' && !receiverBotOpenId) {
    return failure(409, 'receiver_bot_open_id_unavailable', 'Receiver bot open_id is not ready');
  }
  if (operation === 'grant' && receiverBotOpenId && subjectOpenIds.includes(receiverBotOpenId)) {
    return failure(400, 'receiver_cannot_be_subject', 'Receiver bot cannot grant itself chat access', {
      invalidSubjectOpenIds: [receiverBotOpenId],
    });
  }

  // Grant requires current membership. Revoke deliberately does not: an
  // operator must still be able to clean a grant after the subject left the
  // chat. Readback returns only explicitly requested ids and does not enumerate
  // the grant table.
  if (operation === 'grant') {
    const membership = await verifyCurrentChatMembership(input.receiverLarkAppId, chatId, subjectOpenIds, scope, deps);
    if (membership) return membership;
  }

  if (operation === 'readback') {
    let activeMap: Map<string, ExactChatGrantItem>;
    try {
      const items = deps.listActiveChatGrants
        ? deps.listActiveChatGrants(input.receiverLarkAppId, chatId)
        : deps.listGrantedOpenIds(input.receiverLarkAppId, chatId).map(openId => ({ openId }));
      activeMap = new Map(items.map(item => [item.openId, item]));
    } catch (err: any) {
      return failure(500, 'grant_read_failed', err?.message ?? 'Unable to read chat grants');
    }
    const subjects = subjectOpenIds.map((subjectOpenId): ExactChatGrantSubjectResult => {
      const item = activeMap.get(subjectOpenId);
      const isGranted = item !== undefined;
      return {
        subjectOpenId,
        chatGrantActive: isGranted,
        changed: false,
        grantsTalk: isGranted,
        grantsOperate: false,
        ...(item?.quota ? { quota: item.quota } : {}),
        ...(item?.expiresAt !== undefined ? { expiresAt: item.expiresAt } : {}),
      };
    });
    return {
      ok: true,
      operation,
      permissionSource: 'chatGrant',
      talkOnly: true,
      receiverLarkAppId: input.receiverLarkAppId,
      chatId,
      grantsTalk: subjects.every(subject => subject.grantsTalk),
      grantsOperate: false,
      subjects,
    };
  }

  // Optional quota/expiry. The route normalizes the raw option strings; here we
  // only accept positive finite numbers, so direct callers can never smuggle an
  // expiry through a crafted type. durationMs is relative — the absolute
  // expiresAt is anchored once here (before the loop) so a batch shares one
  // timestamp. undefined on either means "no limit / permanent".
  const quota = typeof input.quota === 'number' && Number.isFinite(input.quota) && input.quota > 0
    ? Math.floor(input.quota)
    : undefined;
  const expiresAt = typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs > 0
    ? Date.now() + Math.floor(input.durationMs)
    : undefined;

  const subjects: ExactChatGrantSubjectResult[] = [];
  for (const subjectOpenId of subjectOpenIds) {
    if (operation === 'grant') {
      const result = await deps.addChatGrant(input.receiverLarkAppId, chatId, subjectOpenId, quota, expiresAt);
      if (!result.ok) {
        return failure(500, 'grant_write_failed', result.reason, { partial: subjects });
      }
      subjects.push({
        subjectOpenId,
        chatGrantActive: true,
        changed: result.created,
        grantsTalk: true,
        grantsOperate: false,
        ...(quota !== undefined ? { quota: { limit: quota, used: 0 } } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      });
    } else {
      const result = await deps.removeChatGrant(input.receiverLarkAppId, chatId, subjectOpenId);
      if (!result.ok) {
        return failure(500, 'grant_write_failed', result.reason, { partial: subjects });
      }
      subjects.push({
        subjectOpenId,
        chatGrantActive: false,
        changed: result.removed,
        grantsTalk: false,
        grantsOperate: false,
      });
    }
  }

  return {
    ok: true,
    operation,
    permissionSource: 'chatGrant',
    talkOnly: true,
    receiverLarkAppId: input.receiverLarkAppId,
    chatId,
    grantsTalk: operation === 'grant',
    grantsOperate: false,
    subjects,
  };
}

/**
 * Resolve stable subject app ids inside the receiver daemon, then delegate the
 * actual membership validation, mutation, and readback contract to the existing
 * exact open-id grant primitive.
 */
export async function applyExactChatGrantByLarkAppIds(
  input: ExactChatGrantByLarkAppIdsInput,
  deps: ExactChatGrantDeps = defaultDeps,
): Promise<ExactChatGrantSuccess | ExactChatGrantFailure> {
  if (input.operation !== 'grant' && input.operation !== 'resolve') {
    return failure(
      400,
      'subject_lark_app_ids_grant_only',
      'subjectLarkAppIds may only be used with operation=grant or resolve',
    );
  }
  const operation = input.operation;
  if (typeof input.chatId !== 'string' || !CHAT_ID_RE.test(input.chatId)) {
    return failure(400, 'invalid_chat_id', 'chatId must be a valid oc_ chat id');
  }
  const normalized = normalizeSubjectLarkAppIds(input.subjectLarkAppIds);
  if (!normalized.ok) return normalized;
  const subjectLarkAppIds = normalized.value;
  if (subjectLarkAppIds.length === 0) {
    return failure(400, 'subject_lark_app_ids_required', 'At least one subjectLarkAppId is required');
  }

  let resolved: CurrentChatBotAppResolution;
  try {
    resolved = await deps.resolveCurrentChatBotOpenIdsByLarkAppIds(
      input.receiverLarkAppId,
      input.chatId,
      subjectLarkAppIds,
    );
  } catch (err: any) {
    return failure(
      502,
      'live_membership_unavailable',
      err?.message ?? 'Stable subject identity resolution failed',
      { invalidSubjectLarkAppIds: subjectLarkAppIds },
    );
  }
  if (!resolved.ok) {
    return failure(
      resolved.error === 'live_membership_unavailable' ? 502 : 409,
      resolved.error,
      resolved.message,
      { invalidSubjectLarkAppIds: resolved.invalidSubjectLarkAppIds },
    );
  }

  const mappingByAppId = new Map<string, CurrentChatBotAppMapping>();
  const mappedOpenIds = new Set<string>();
  let invalidMapping = false;
  for (const mapping of resolved.mappings) {
    if (
      !subjectLarkAppIds.includes(mapping.larkAppId)
      || mappingByAppId.has(mapping.larkAppId)
      || !OPEN_ID_RE.test(mapping.subjectOpenId)
      || mappedOpenIds.has(mapping.subjectOpenId)
    ) {
      invalidMapping = true;
      break;
    }
    mappingByAppId.set(mapping.larkAppId, mapping);
    mappedOpenIds.add(mapping.subjectOpenId);
  }
  const subjectMappings = subjectLarkAppIds.map(appId => mappingByAppId.get(appId));
  if (invalidMapping || subjectMappings.some(mapping => !mapping)) {
    return failure(502, 'subject_mapping_invalid', 'Stable subject resolution returned an incomplete mapping', {
      invalidSubjectLarkAppIds: subjectLarkAppIds.filter(appId => !mappingByAppId.has(appId)),
    });
  }
  const completeMappings = subjectMappings as CurrentChatBotAppMapping[];
  if (operation === 'resolve') {
    return {
      ok: true,
      operation: 'resolve',
      permissionSource: 'chatGrant',
      talkOnly: true,
      receiverLarkAppId: input.receiverLarkAppId,
      chatId: input.chatId,
      grantsTalk: false,
      grantsOperate: false,
      subjects: [],
      subjectMappings: completeMappings,
    };
  }
  const result = await applyExactChatGrantInScope({
    operation: 'grant',
    receiverLarkAppId: input.receiverLarkAppId,
    chatId: input.chatId,
    subjectOpenIds: completeMappings.map(mapping => mapping.subjectOpenId),
    quota: input.quota,
    durationMs: input.durationMs,
  }, 'bots', deps);
  if (!result.ok) return result;
  return { ...result, subjectMappings: completeMappings };
}

/** Shared endpoint entry point; callers must provide exactly one subject form. */
export async function applyExactChatGrantRequest(
  input: ExactChatGrantRequestInput,
  deps: ExactChatGrantDeps = defaultDeps,
): Promise<ExactChatGrantSuccess | ExactChatGrantFailure> {
  if ('subjectLarkAppIds' in input) return applyExactChatGrantByLarkAppIds(input, deps);
  return applyExactChatGrant(input, deps);
}
