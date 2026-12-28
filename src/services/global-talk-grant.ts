/**
 * Per-bot global talk grants (`globalGrants`, talk-only).
 *
 * Grants listed subjects talk access across EVERY group and DM for the
 * receiver bot, without having to re-grant per chat. Intentionally writes
 * only `globalGrants` (+ its `global:<openId>` quota and expiry records):
 * it never touches `allowedUsers`, `allowedChatGroups`, or operate permissions.
 */
import { getBot, getBotOpenId, getOwnerOpenId } from '../bot-registry.js';
import { isGrantDurationOption, MAX_GRANT_QUOTA } from './grant-policy.js';
import {
  addGlobalGrant,
  getGrantExpiresAt,
  globalQuotaKey,
  removeGlobalGrant,
} from './grant-store.js';

export type GlobalTalkGrantOperation = 'grant' | 'revoke' | 'readback';

export interface GlobalTalkGrantItem {
  openId: string;
  quota?: { limit: number; used: number };
  expiresAt?: number;
}

export interface GlobalTalkGrantInput {
  operation: unknown;
  receiverLarkAppId: string;
  subjectOpenIds: unknown;
  /** Optional per-subject message quota (positive integer <= MAX_GRANT_QUOTA). */
  quota?: unknown;
  /** Optional relative validity window in ms; converted server-side to expiresAt. */
  durationMs?: unknown;
}

export interface GlobalTalkGrantSubjectResult {
  subjectOpenId: string;
  globalGrantActive: boolean;
  changed: boolean;
  grantsTalk: boolean;
  grantsOperate: false;
  quota?: { limit: number; used: number };
  expiresAt?: number;
}

export interface GlobalTalkGrantSuccess {
  ok: true;
  operation: GlobalTalkGrantOperation;
  permissionSource: 'globalGrant';
  talkOnly: true;
  receiverLarkAppId: string;
  grantsTalk: boolean;
  grantsOperate: false;
  subjects: GlobalTalkGrantSubjectResult[];
}

export interface GlobalTalkGrantListSuccess {
  ok: true;
  permissionSource: 'globalGrant';
  talkOnly: true;
  receiverLarkAppId: string;
  items: GlobalTalkGrantItem[];
}

export interface GlobalTalkGrantFailure {
  ok: false;
  status: number;
  error: string;
  message: string;
  invalidSubjectOpenIds?: string[];
  partial?: GlobalTalkGrantSubjectResult[];
}

type GrantMutationResult =
  | { ok: true; created: boolean }
  | { ok: false; reason: string };
type RevokeMutationResult =
  | { ok: true; removed: boolean }
  | { ok: false; reason: string };

export interface GlobalTalkGrantDeps {
  now(): number;
  getOwnerOpenId(larkAppId: string): string | undefined;
  getReceiverBotOpenId(larkAppId: string): string | undefined;
  addGlobalGrant(
    larkAppId: string,
    openId: string,
    quota?: number,
    expiresAt?: number,
  ): Promise<GrantMutationResult>;
  removeGlobalGrant(larkAppId: string, openId: string): Promise<RevokeMutationResult>;
  listActiveGlobalGrants(larkAppId: string, now: number): GlobalTalkGrantItem[];
}

const OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{1,128}$/;
export const MAX_GLOBAL_TALK_GRANT_SUBJECTS = 50;

const defaultDeps: GlobalTalkGrantDeps = {
  now: () => Date.now(),
  getOwnerOpenId,
  getReceiverBotOpenId: getBotOpenId,
  addGlobalGrant,
  removeGlobalGrant,
  listActiveGlobalGrants: (larkAppId, now) => {
    const bot = getBot(larkAppId);
    const ids = bot.config.globalGrants ?? [];
    const quotaState = bot.config.quotaState ?? {};
    const out: GlobalTalkGrantItem[] = [];
    for (const openId of ids) {
      const key = globalQuotaKey(openId);
      const expiresAt = getGrantExpiresAt(larkAppId, key);
      if (expiresAt !== undefined && (!Number.isFinite(expiresAt) || expiresAt <= now)) continue;
      const quotaRec = quotaState[key];
      const quota = quotaRec && typeof quotaRec.limit === 'number' && typeof quotaRec.used === 'number'
        ? { limit: quotaRec.limit, used: quotaRec.used }
        : undefined;
      out.push({
        openId,
        ...(quota ? { quota } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      });
    }
    return out;
  },
};

function failure(
  status: number,
  error: string,
  message: string,
  extra?: Pick<GlobalTalkGrantFailure, 'invalidSubjectOpenIds' | 'partial'>,
): GlobalTalkGrantFailure {
  return { ok: false, status, error, message, ...extra };
}

function normalizeSubjectOpenIds(raw: unknown): { ok: true; value: string[] } | GlobalTalkGrantFailure {
  if (!Array.isArray(raw) || !raw.every(value => typeof value === 'string')) {
    return failure(400, 'subject_open_ids_required', 'subjectOpenIds must be an array of ou_ open_ids');
  }
  const unique: string[] = [];
  const invalid: string[] = [];
  for (const item of raw) {
    const trimmed = item.trim();
    if (!OPEN_ID_RE.test(trimmed)) {
      invalid.push(item);
      continue;
    }
    if (!unique.includes(trimmed)) unique.push(trimmed);
  }
  if (invalid.length > 0) {
    return failure(
      400,
      'invalid_subject_open_ids',
      'Every subjectOpenId must be a valid ou_ open_id',
      { invalidSubjectOpenIds: invalid },
    );
  }
  if (unique.length === 0) {
    return failure(400, 'subject_open_ids_empty', 'At least one subjectOpenId is required');
  }
  if (unique.length > MAX_GLOBAL_TALK_GRANT_SUBJECTS) {
    return failure(
      400,
      'too_many_subjects',
      `At most ${MAX_GLOBAL_TALK_GRANT_SUBJECTS} subjects may be processed per request`,
    );
  }
  return { ok: true, value: unique };
}

export function listGlobalTalkGrants(
  larkAppId: string,
  deps: Partial<GlobalTalkGrantDeps> = {},
): GlobalTalkGrantListSuccess | GlobalTalkGrantFailure {
  const resolved: GlobalTalkGrantDeps = { ...defaultDeps, ...deps };
  try {
    const items = resolved.listActiveGlobalGrants(larkAppId, resolved.now());
    return {
      ok: true,
      permissionSource: 'globalGrant',
      talkOnly: true,
      receiverLarkAppId: larkAppId,
      items,
    };
  } catch {
    return failure(404, 'bot_not_registered', 'Bot is not registered');
  }
}

export async function applyGlobalTalkGrantRequest(
  input: GlobalTalkGrantInput,
  deps: Partial<GlobalTalkGrantDeps> = {},
): Promise<GlobalTalkGrantSuccess | GlobalTalkGrantFailure> {
  const resolved: GlobalTalkGrantDeps = { ...defaultDeps, ...deps };
  const operation = input.operation;
  if (operation !== 'grant' && operation !== 'revoke' && operation !== 'readback') {
    return failure(400, 'invalid_operation', 'operation must be grant, revoke, or readback');
  }
  const normalizedIds = normalizeSubjectOpenIds(input.subjectOpenIds);
  if (!normalizedIds.ok) return normalizedIds;
  const subjectOpenIds = normalizedIds.value;

  let quota: number | undefined;
  let expiresAt: number | undefined;
  if (operation === 'grant') {
    // A global grant is also a restriction anchor. Never let this entrypoint
    // create an ownerless access-policy island that later expires into open mode.
    if (!resolved.getOwnerOpenId(input.receiverLarkAppId)) {
      return failure(422, 'receiver_owner_missing', 'Receiver bot has no resolved owner');
    }
    if (input.quota !== undefined) {
      if (typeof input.quota !== 'number' || !Number.isSafeInteger(input.quota) || input.quota <= 0 || input.quota > MAX_GRANT_QUOTA) {
        return failure(400, 'invalid_quota', `quota must be an integer between 1 and ${MAX_GRANT_QUOTA}`);
      }
      quota = input.quota;
    }
    if (input.durationMs !== undefined) {
      if (!isGrantDurationOption(input.durationMs)) {
        return failure(400, 'invalid_duration', 'durationMs must be a supported grant duration option');
      }
      expiresAt = resolved.now() + input.durationMs;
    }
    const selfOpenId = resolved.getReceiverBotOpenId(input.receiverLarkAppId);
    if (selfOpenId && subjectOpenIds.includes(selfOpenId)) {
      return failure(
        400,
        'receiver_cannot_be_subject',
        'A bot cannot grant global talk access to itself',
        { invalidSubjectOpenIds: [selfOpenId] },
      );
    }
  }

  if (operation === 'readback') {
    let activeMap: Map<string, GlobalTalkGrantItem>;
    try {
      activeMap = new Map(
        resolved.listActiveGlobalGrants(input.receiverLarkAppId, resolved.now()).map(item => [item.openId, item]),
      );
    } catch {
      return failure(404, 'bot_not_registered', 'Bot is not registered');
    }
    const subjects: GlobalTalkGrantSubjectResult[] = subjectOpenIds.map(openId => {
      const item = activeMap.get(openId);
      const active = item !== undefined;
      return {
        subjectOpenId: openId,
        globalGrantActive: active,
        changed: false,
        grantsTalk: active,
        grantsOperate: false,
        ...(item?.quota ? { quota: item.quota } : {}),
        ...(item?.expiresAt !== undefined ? { expiresAt: item.expiresAt } : {}),
      };
    });
    return {
      ok: true,
      operation: 'readback',
      permissionSource: 'globalGrant',
      talkOnly: true,
      receiverLarkAppId: input.receiverLarkAppId,
      grantsTalk: subjects.every(subject => subject.grantsTalk),
      grantsOperate: false,
      subjects,
    };
  }

  const subjects: GlobalTalkGrantSubjectResult[] = [];
  for (const openId of subjectOpenIds) {
    if (operation === 'grant') {
      let res: GrantMutationResult;
      try {
        res = await resolved.addGlobalGrant(input.receiverLarkAppId, openId, quota, expiresAt);
      } catch (error) {
        // Real stores may throw (EISDIR, SQLite trigger/abort) instead of returning
        // a failure result. Do not erase already committed subjects in that case.
        return failure(500, 'grant_write_failed', `Failed to grant global talk access to ${openId}: ${error instanceof Error ? error.message : String(error)}`, {
          ...(subjects.length > 0 ? { partial: subjects } : {}),
        });
      }
      if (!res.ok) {
        const status = res.reason === 'bot_not_registered' ? 404 : 500;
        return failure(status, res.reason, `Failed to grant global talk access to ${openId}`, {
          ...(subjects.length > 0 ? { partial: subjects } : {}),
        });
      }
      subjects.push({
        subjectOpenId: openId,
        globalGrantActive: true,
        changed: res.created,
        grantsTalk: true,
        grantsOperate: false,
        ...(quota !== undefined ? { quota: { limit: quota, used: 0 } } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      });
    } else {
      let res: RevokeMutationResult;
      try {
        res = await resolved.removeGlobalGrant(input.receiverLarkAppId, openId);
      } catch (error) {
        return failure(500, 'revoke_write_failed', `Failed to revoke global talk access for ${openId}: ${error instanceof Error ? error.message : String(error)}`, {
          ...(subjects.length > 0 ? { partial: subjects } : {}),
        });
      }
      if (!res.ok) {
        const status = res.reason === 'bot_not_registered' ? 404
          : res.reason === 'would_open_bot' ? 409 : 500;
        return failure(status, res.reason, `Failed to revoke global talk access for ${openId}`, {
          ...(subjects.length > 0 ? { partial: subjects } : {}),
        });
      }
      subjects.push({
        subjectOpenId: openId,
        globalGrantActive: false,
        changed: res.removed,
        grantsTalk: false,
        grantsOperate: false,
      });
    }
  }

  return {
    ok: true,
    operation,
    permissionSource: 'globalGrant',
    talkOnly: true,
    receiverLarkAppId: input.receiverLarkAppId,
    grantsTalk: operation === 'grant',
    grantsOperate: false,
    subjects,
  };
}
