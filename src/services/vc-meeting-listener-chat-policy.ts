export const VC_MEETING_LISTENER_CHAT_INVITE_ROLES = [
  'bot_owner',
  'inviter',
  'meeting_host',
] as const;

export type VcMeetingListenerChatInviteRole = (typeof VC_MEETING_LISTENER_CHAT_INVITE_ROLES)[number];

export const VC_MEETING_LISTENER_CHAT_OWNER_MODES = [
  'bot_owner',
  'inviter',
  'meeting_host',
  'none',
] as const;

export type VcMeetingListenerChatOwnerMode = (typeof VC_MEETING_LISTENER_CHAT_OWNER_MODES)[number];

export interface VcMeetingListenerChatPolicy {
  /** Non-empty deduplicated list of roles to invite when creating `会议监听-*`. Default: ['bot_owner']. */
  invitees: VcMeetingListenerChatInviteRole[];
  /** Who receives group ownership (single target, since Lark groups have one owner). Default: 'bot_owner'. */
  ownerMode: VcMeetingListenerChatOwnerMode;
}

export const DEFAULT_VC_MEETING_LISTENER_CHAT_POLICY: Readonly<VcMeetingListenerChatPolicy> =
  Object.freeze<VcMeetingListenerChatPolicy>({
    invitees: ['bot_owner'],
    ownerMode: 'bot_owner',
  });

const INVITE_ROLE_SET = new Set<string>(VC_MEETING_LISTENER_CHAT_INVITE_ROLES);
const OWNER_MODE_SET = new Set<string>(VC_MEETING_LISTENER_CHAT_OWNER_MODES);

export function isVcMeetingListenerChatInviteRole(value: unknown): value is VcMeetingListenerChatInviteRole {
  return typeof value === 'string' && INVITE_ROLE_SET.has(value);
}

export function isVcMeetingListenerChatOwnerMode(value: unknown): value is VcMeetingListenerChatOwnerMode {
  return typeof value === 'string' && OWNER_MODE_SET.has(value);
}

export function normalizeVcMeetingListenerChatPolicy(raw: unknown): Partial<VcMeetingListenerChatPolicy> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('listenerChatPolicy must be an object');
  }
  const result: Partial<VcMeetingListenerChatPolicy> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (key === 'invitees') {
      if (!Array.isArray(value) || value.length === 0) {
        throw new Error('listenerChatPolicy.invitees must be a non-empty array');
      }
      const deduped: VcMeetingListenerChatInviteRole[] = [];
      for (const item of value) {
        if (!isVcMeetingListenerChatInviteRole(item)) {
          throw new Error(`invalid listenerChatPolicy.invitees item: ${String(item)}`);
        }
        if (!deduped.includes(item)) deduped.push(item);
      }
      result.invitees = deduped;
    } else if (key === 'ownerMode') {
      if (!isVcMeetingListenerChatOwnerMode(value)) {
        throw new Error(`invalid listenerChatPolicy.ownerMode: ${String(value)}`);
      }
      result.ownerMode = value;
    } else {
      throw new Error(`invalid listenerChatPolicy field: ${key}`);
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function resolveVcMeetingListenerChatPolicy(
  policy?: Partial<VcMeetingListenerChatPolicy>,
): VcMeetingListenerChatPolicy {
  const normalized = normalizeVcMeetingListenerChatPolicy(policy);
  return {
    invitees: normalized?.invitees ? [...normalized.invitees] : [...DEFAULT_VC_MEETING_LISTENER_CHAT_POLICY.invitees],
    ownerMode: normalized?.ownerMode ?? DEFAULT_VC_MEETING_LISTENER_CHAT_POLICY.ownerMode,
  };
}

function isDefaultVcMeetingListenerChatPolicy(
  policy: Partial<VcMeetingListenerChatPolicy> | undefined,
): boolean {
  const resolved = resolveVcMeetingListenerChatPolicy(policy);
  return resolved.invitees.length === DEFAULT_VC_MEETING_LISTENER_CHAT_POLICY.invitees.length
    && resolved.invitees.every((role, index) => role === DEFAULT_VC_MEETING_LISTENER_CHAT_POLICY.invitees[index])
    && resolved.ownerMode === DEFAULT_VC_MEETING_LISTENER_CHAT_POLICY.ownerMode;
}

/**
 * Apply a Dashboard/API patch to the raw bots.json VC config. The default
 * policy is stored by absence, so saving an unchanged default must not create a
 * new explicit config key.
 */
export function applyVcMeetingListenerChatPolicyPatch(
  vc: Record<string, unknown>,
  patch: Partial<VcMeetingListenerChatPolicy> | null | undefined,
): void {
  if (patch === null) {
    delete vc.listenerChatPolicy;
    return;
  }
  if (patch === undefined) return;

  const normalized = normalizeVcMeetingListenerChatPolicy(patch);
  if (!normalized || isDefaultVcMeetingListenerChatPolicy(normalized)) {
    delete vc.listenerChatPolicy;
    return;
  }
  vc.listenerChatPolicy = normalized;
}

export interface VcMeetingListenerChatCandidates {
  botOwnerOpenId?: string;
  inviterOpenId?: string;
  hostOpenId?: string;
}

export interface VcMeetingListenerChatTargets {
  userOpenIds: string[];
  transferOwnerTo?: string;
  notifyOwnerOpenId?: string;
}

function cleanOpenId(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function dedupeOpenIds(values: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const id = cleanOpenId(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Resolves initial invitees and group-ownership transfer target for a newly
 * created `会议监听-*` group.
 *
 * Defaults (`invitees: ['bot_owner']`, `ownerMode: 'bot_owner'`) preserve the
 * legacy behavior of inviting and transferring ownership to the bot owner.
 */
export function resolveVcMeetingListenerChatTargets(
  policy: VcMeetingListenerChatPolicy,
  candidates: VcMeetingListenerChatCandidates,
): VcMeetingListenerChatTargets {
  const botOwner = cleanOpenId(candidates.botOwnerOpenId);
  const inviter = cleanOpenId(candidates.inviterOpenId);
  const host = cleanOpenId(candidates.hostOpenId);

  const rawInvitees: (string | undefined)[] = [];
  for (const role of policy.invitees) {
    switch (role) {
      case 'bot_owner':
        rawInvitees.push(botOwner);
        break;
      case 'inviter':
        rawInvitees.push(inviter);
        break;
      case 'meeting_host':
        rawInvitees.push(host);
        break;
    }
  }

  let userOpenIds = dedupeOpenIds(rawInvitees);
  // The default role is bot_owner only. When that identity is unavailable, the
  // legacy path fails closed instead of silently inviting a meeting-derived
  // actor. Fallback applies only to policies that explicitly opt into other
  // roles (or an owner mode that names another target).
  const onlyDefaultBotOwnerRole = policy.invitees.length === 1
    && policy.invitees[0] === 'bot_owner';
  if (userOpenIds.length === 0 && !onlyDefaultBotOwnerRole) {
    // Graceful fallback when none of the configured roles resolved to a known open_id.
    userOpenIds = dedupeOpenIds([inviter ?? host ?? botOwner]);
  }

  let transferOwnerTo: string | undefined;
  switch (policy.ownerMode) {
    case 'none':
      transferOwnerTo = undefined;
      break;
    case 'bot_owner':
      // Do not substitute an invited meeting actor when the configured Bot
      // Owner identity is unavailable. The bot remains owner instead.
      transferOwnerTo = botOwner;
      break;
    case 'inviter':
      transferOwnerTo = inviter ?? host ?? userOpenIds[0];
      break;
    case 'meeting_host':
      transferOwnerTo = host ?? inviter ?? userOpenIds[0];
      break;
  }

  // Lark requires the ownership-transfer target to be a member of the chat.
  if (transferOwnerTo && !userOpenIds.includes(transferOwnerTo)) {
    userOpenIds = dedupeOpenIds([...userOpenIds, transferOwnerTo]);
  }

  return {
    userOpenIds,
    ...(transferOwnerTo ? { transferOwnerTo, notifyOwnerOpenId: transferOwnerTo } : {}),
  };
}
