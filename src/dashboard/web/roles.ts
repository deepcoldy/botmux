import type {
  EffectiveRoleValue,
  RoleProfileEntryLike,
} from './role-profile-match.js';
import { effectiveRoleKey, loadEffectiveRoleMap } from './role-batch.js';
import { readJson, requestJson } from './dashboard-api.js';
import type { GroupDefaultModels } from '../../core/group-default-models.js';
import type { RoleCompositionMode } from '../../core/role-resolver.js';
import type { RoleInjectMode } from '../../core/role-inject-mode.js';
import type { ListenerContentPolicy } from '../../services/message-listener-content-policy.js';

export interface BotInfo {
  larkAppId: string;
  botName: string;
  inChat: boolean;
  hasRole: boolean;
  hasMessageListener?: boolean;
  hasMessageListenerConfig?: boolean;
  agentCliId?: string;
  agentModel?: string;
  agentReasoningEffort?: string;
  agentServiceTier?: string;
  defaultModels?: GroupDefaultModels;
  oncallChat: unknown;
}

export interface DashboardBot {
  larkAppId: string;
  botName: string;
  botAvatarUrl?: string;
}

export interface GroupInfo {
  chatId: string;
  name?: string;
  memberBots: BotInfo[];
}

export type { RoleCompositionMode, RoleInjectMode };

export function roleInjectOptions(tr: (key: string) => string, compact = true): Array<{ value: RoleInjectMode; label: string }> {
  return [
    { value: 'every', label: tr('roles.injectModeEvery') },
    { value: 'once', label: tr('roles.injectModeOnce') },
    ...(compact ? [{ value: 'compact' as const, label: tr('roles.injectModeCompact') }] : []),
  ];
}

export interface RoleData {
  chatId: string;
  content: string | null;
  byteLength: number;
  hasRole: boolean;
  injectMode?: RoleInjectMode;
  compositionMode?: RoleCompositionMode | null;
  effectiveTruncated?: boolean;
  dispatchCompletionEnabled?: boolean;
  replyPrivately?: boolean;
  privateReplyNotice?: string;
  effectiveContent?: string | null;
  effectiveSource?: string;
  hasEffectiveRole?: boolean;
}

export interface MessageListenerData {
  autoCloseAfterCompletion?: boolean;
  enabled: boolean;
  name?: string;
  replyCardTitle?: string;
  workingDir?: string;
  prompt: string;
  senderPolicy?: {
    mode?: 'all_except_excluded' | 'include_only';
    includeSenderOpenIds?: string[];
    excludeSenderOpenIds?: string[];
    excludeSenderKinds?: Record<string, 'user' | 'bot'>;
    includeSenderTypes?: Array<'user' | 'bot'>;
    excludeSenderTypes?: Array<'user' | 'bot'>;
    excludeSelf?: boolean;
  };
  messagePolicy?: {
    includeMsgTypes?: string[];
    scope?: 'top_level';
  };
  /**
   * Optional daemon-side keyword pre-filter. No inclusion/exclusion terms = match every
   * message. Keywords are case-insensitive substrings. matchMode 'any'
   * (default) needs one keyword to hit; 'all' needs every keyword to hit.
   * Any excludeKeywords hit rejects the message regardless of matchMode.
   * V1 is keyword-only: regexes are not evaluated on the daemon main loop
   * (catastrophic-backtracking DoS risk).
   */
  contentPolicy?: ListenerContentPolicy;
  preflight?: import('../../services/message-listener-preflight-config.js').ListenerPreflightConfig;
  replyPolicy?: { mode?: import('../../services/message-listener-reply-policy.js').MessageListenerReplyMode; sessionMode?: 'per_message' };
}

export function mergeListenerContentPolicy(
  current: MessageListenerData['contentPolicy'],
  patch: NonNullable<MessageListenerData['contentPolicy']>,
): NonNullable<MessageListenerData['contentPolicy']> {
  return { ...(current ?? {}), ...patch };
}

export interface MessageListenerPreviewItem {
  messageId: string;
  createTime?: string;
  messageText: string;
  messageTitle?: string;
  msgType: string;
  senderOpenId?: string;
  senderName?: string;
  senderType: 'user' | 'bot';
}

export type MessageListenerRunPreviewState = import('../../services/message-listener-run-preview-store.js').MessageListenerRunPreviewState;

export interface MessageListenerRunPreviewResult {
  runId?: string;
  messageId: string;
  ok: boolean;
  state?: MessageListenerRunPreviewState;
  action?: string;
  sessionId?: string;
  triggerId?: string;
  error?: string;
  replyMessageId?: string;
  createdAt?: string;
  updatedAt?: string;
  finishedAt?: string;
}

export interface MessageListenerPreviewResponse {
  ok: boolean;
  requestedLimit: number;
  matches: MessageListenerPreviewItem[];
  preflight?: import('../../services/message-listener-preflight-config.js').ListenerPreflightVerdict;
  runId?: string;
  results?: MessageListenerRunPreviewResult[];
  error?: string;
}

export interface MessageListenerRunPreviewStatusResponse {
  ok: boolean;
  runId?: string;
  results?: MessageListenerRunPreviewResult[];
  error?: string;
}

export interface GroupMemberDisplay {
  openId: string;
  name: string;
  memberType: 'user' | 'bot' | 'unknown';
  /** The viewing bot's own row (it cannot be granted access to itself). */
  self?: boolean;
  /** Configured Feishu app ID when this bot maps to a local botmux bot. */
  larkAppId?: string;
}

export interface RoleProfileSummary {
  profileId: string;
  entryCount: number;
  updatedAt: number | null;
  botEntries?: Array<{ larkAppId: string; hasEntry: boolean }>;
}

export interface RoleProfileEntry {
  profileId: string;
  larkAppId: string;
  content: string;
  byteLength: number;
  updatedAt: number | null;
}

export interface RoleProfileEntryData {
  profileId: string;
  larkAppId: string;
  content: string | null;
  byteLength: number;
  hasEntry: boolean;
}

export interface RoleProfileContext {
  entriesByProfile: Map<string, RoleProfileEntryLike[]>;
  effectiveRolesByBot: Map<string, EffectiveRoleValue>;
}

export interface RoleProfileApplyResult {
  larkAppId: string;
  ok: boolean;
  status: number;
  error?: unknown;
  wouldRefuse?: boolean;
}

// Keep in sync with MAX_ROLE_BYTES in core/role-resolver.ts (this is a browser
// bundle, so it can't import the Node module — mirror the value here).
export const MAX_ROLE_BYTES = 32768;
export const ROLE_WARN_BYTES = Math.floor(MAX_ROLE_BYTES * 0.95);
export const MAX_MESSAGE_LISTENER_PROMPT_BYTES = 32768;
export const MESSAGE_LISTENER_WARN_BYTES = Math.floor(MAX_MESSAGE_LISTENER_PROMPT_BYTES * 0.95);
export const DEFAULT_MESSAGE_LISTENER_PREVIEW_LIMIT = 5;
export const MAX_MESSAGE_LISTENER_PREVIEW_LIMIT = 20;

const PROFILE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export function isValidProfileId(profileId: string): boolean {
  return PROFILE_ID_RE.test(profileId) && profileId !== '.' && profileId !== '..';
}

export function hashChatId(hash = location.hash): string | null {
  const [, query = ''] = hash.split('?');
  const chatId = new URLSearchParams(query).get('chatId')?.trim();
  return chatId || null;
}

export function hashBotId(hash = location.hash): string | null {
  const [, query = ''] = hash.split('?');
  const botId = new URLSearchParams(query).get('botId')?.trim();
  return botId || null;
}

export function roleKey(larkAppId: string, chatId: string): string {
  return effectiveRoleKey(larkAppId, chatId);
}

export function byteLength(s: string): number {
  return new TextEncoder().encode(s).length;
}

export function botRoleCount(group: GroupInfo): number {
  return group.memberBots.filter(bot => bot.inChat && bot.hasRole).length;
}

export function botInChatCount(group: GroupInfo): number {
  return group.memberBots.filter(bot => bot.inChat).length;
}

export function entryForBot(entries: RoleProfileEntry[], larkAppId: string | null): RoleProfileEntry | undefined {
  return larkAppId ? entries.find(entry => entry.larkAppId === larkAppId) : undefined;
}

/** Rank by configured listener count, then present Bot count; preserve the API order on ties. */
export function sortRoleGroups(groups: readonly GroupInfo[]): GroupInfo[] {
  return groups.map(group => {
    const bots = group.memberBots.filter(bot => bot.inChat);
    return { group, bots: bots.length, listeners: bots.filter(bot => bot.hasMessageListenerConfig ?? bot.hasMessageListener).length };
  }).sort((a, b) => b.listeners - a.listeners || b.bots - a.bots).map(entry => entry.group);
}

export function filterRoleGroups(groups: GroupInfo[], filter: string): GroupInfo[] {
  const q = filter.toLowerCase();
  if (!q) return groups;
  return groups.filter(group => {
    const matchGroup = group.chatId.toLowerCase().includes(q) || (group.name ?? '').toLowerCase().includes(q);
    const matchBot = group.memberBots.some(bot =>
      bot.larkAppId.toLowerCase().includes(q) || (bot.botName ?? '').toLowerCase().includes(q),
    );
    return matchGroup || matchBot;
  });
}

export function filterRoleProfiles(profiles: RoleProfileSummary[], filter: string): RoleProfileSummary[] {
  const q = filter.toLowerCase();
  return profiles.filter(profile => !q || profile.profileId.toLowerCase().includes(q));
}

export async function loadGroups(): Promise<{ groups: GroupInfo[]; bots: DashboardBot[] }> {
  const r = await fetch('/api/groups');
  const data = await readJson(r);
  // readJson deliberately turns error/non-JSON bodies into {}. Never interpret
  // that fallback as an empty group tree: callers retain the last good snapshot.
  if (!r.ok || !Array.isArray(data?.chats)) throw new Error('groups_read_failed');
  return {
    bots: (data.bots ?? []).map((bot: any) => ({
      larkAppId: bot.larkAppId,
      botName: bot.botName ?? bot.larkAppId,
      botAvatarUrl: bot.botAvatarUrl,
    })),
    groups: (data.chats ?? []).map((chat: any) => ({
      chatId: chat.chatId,
      name: chat.name ?? chat.chatId,
      memberBots: (chat.memberBots ?? []).map((member: any) => ({
        larkAppId: member.larkAppId,
        botName: member.botName ?? member.larkAppId,
        inChat: member.inChat ?? false,
        hasRole: member.hasRole ?? false,
        hasMessageListener: member.hasMessageListener ?? false,
        hasMessageListenerConfig: member.hasMessageListenerConfig ?? member.hasMessageListener ?? false,
        agentCliId: member.agentCliId ?? member.cliId,
        agentModel: member.agentModel,
        agentReasoningEffort: member.agentReasoningEffort,
        agentServiceTier: member.agentServiceTier,
        defaultModels: member.defaultModels,
        oncallChat: member.oncallChat ?? null,
      })),
    })),
  };
}

export async function loadProfiles(): Promise<RoleProfileSummary[]> {
  const r = await fetch('/api/role-profiles');
  const data = await readJson(r);
  return data.profiles ?? [];
}

export async function loadProfileEntries(profileId: string): Promise<RoleProfileEntry[]> {
  const r = await fetch(`/api/role-profiles/${encodeURIComponent(profileId)}`);
  const data = await readJson(r);
  return data.entries ?? [];
}

export async function loadRole(larkAppId: string, chatId: string): Promise<RoleData> {
  const r = await fetch(`/api/roles/${encodeURIComponent(larkAppId)}/${encodeURIComponent(chatId)}`);
  const role = await readJson<RoleData>(r);
  if (!r.ok || typeof role?.hasRole !== 'boolean'
    || (role.hasRole ? typeof role.content !== 'string' : role.content != null)
    || (role.chatId !== undefined && role.chatId !== chatId)) throw new Error('role_read_failed');
  if (role.compositionMode !== undefined && role.compositionMode !== 'append' && role.compositionMode !== 'replace') {
    return { ...role, compositionMode: null };
  }
  return role;
}

export type RoleSavePayload = { compositionMode: RoleCompositionMode } | {
  content: string;
  injectMode: RoleInjectMode;
  dispatchCompletionEnabled: boolean;
  compositionMode?: RoleCompositionMode;
};

export async function saveRole(larkAppId: string, chatId: string, payload: RoleSavePayload): Promise<boolean> {
  const r = await fetch(`/api/roles/${encodeURIComponent(larkAppId)}/${encodeURIComponent(chatId)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await readJson<{ ok?: boolean; changed?: boolean }>(r);
  return r.ok && body?.ok === true && (!('content' in payload) || body.changed !== false);
}

/** Persist only the injection mode (no content) — used when toggling the mode
 *  select, which can apply even to a chat whose role comes from the team default. */
export async function saveInjectMode(larkAppId: string, chatId: string, injectMode: RoleInjectMode): Promise<boolean> {
  const r = await fetch(`/api/roles/${encodeURIComponent(larkAppId)}/${encodeURIComponent(chatId)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ injectMode }),
  });
  return r.ok;
}

export async function saveDispatchCompletionEnabled(
  larkAppId: string,
  chatId: string,
  dispatchCompletionEnabled: boolean,
): Promise<boolean> {
  const r = await fetch(`/api/roles/${encodeURIComponent(larkAppId)}/${encodeURIComponent(chatId)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dispatchCompletionEnabled }),
  });
  return r.ok;
}

export async function deleteRole(larkAppId: string, chatId: string): Promise<boolean> {
  const r = await fetch(`/api/roles/${encodeURIComponent(larkAppId)}/${encodeURIComponent(chatId)}`, { method: 'DELETE' });
  return r.ok;
}

export function normalizeListenerPreviewLimit(limit: number): number {
  if (!Number.isFinite(limit)) return DEFAULT_MESSAGE_LISTENER_PREVIEW_LIMIT;
  return Math.min(MAX_MESSAGE_LISTENER_PREVIEW_LIMIT, Math.max(1, Math.floor(limit)));
}

function padDatePart(value: number): string {
  return String(value).padStart(2, '0');
}

export function formatListenerPreviewTime(createTime: string | undefined): string {
  if (!createTime) return '';
  const raw = Number(createTime);
  if (!Number.isFinite(raw) || raw <= 0) return '';
  const ms = raw < 1_000_000_000_000 ? raw * 1000 : raw;
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return '';
  return [
    date.getFullYear(),
    '-',
    padDatePart(date.getMonth() + 1),
    '-',
    padDatePart(date.getDate()),
    ' ',
    padDatePart(date.getHours()),
    ':',
    padDatePart(date.getMinutes()),
    ':',
    padDatePart(date.getSeconds()),
  ].join('');
}

export async function previewMessageListener(
  larkAppId: string,
  chatId: string,
  listener: MessageListenerData,
  limit: number,
  preflight = false,
): Promise<MessageListenerPreviewResponse> {
  const r = await fetch(`/api/message-listeners/${encodeURIComponent(larkAppId)}/${encodeURIComponent(chatId)}/${preflight ? 'preflight-preview' : 'preview'}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ listener, limit: normalizeListenerPreviewLimit(limit) }),
  });
  const body = await readJson(r);
  return {
    ok: r.ok && body.ok !== false,
    requestedLimit: body.requestedLimit ?? normalizeListenerPreviewLimit(limit),
    matches: body.matches ?? [],
    ...(preflight ? { preflight: body.preflight } : {}),
    error: body.error,
  };
}

export async function runMessageListenerPreview(
  larkAppId: string,
  chatId: string,
  listener: MessageListenerData,
  limit: number,
): Promise<MessageListenerPreviewResponse> {
  const r = await fetch(`/api/message-listeners/${encodeURIComponent(larkAppId)}/${encodeURIComponent(chatId)}/run-preview`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ listener, limit: normalizeListenerPreviewLimit(limit) }),
  });
  const body = await readJson(r);
  return {
    ok: r.ok && body.ok !== false,
    runId: r.ok && typeof body.runId === 'string' && body.runId.trim() ? body.runId : undefined,
    requestedLimit: body.requestedLimit ?? normalizeListenerPreviewLimit(limit),
    matches: body.matches ?? [],
    results: body.results,
    error: body.error,
  };
}

export async function loadMessageListenerRunPreviewStatus(
  larkAppId: string,
  chatId: string,
  runId: string,
): Promise<MessageListenerRunPreviewStatusResponse> {
  const r = await fetch(`/api/message-listeners/${encodeURIComponent(larkAppId)}/${encodeURIComponent(chatId)}/run-preview/${encodeURIComponent(runId)}`);
  const body = await readJson(r);
  return {
    ok: r.ok && body.ok === true && body.runId === runId && Array.isArray(body.results),
    runId: body.runId,
    results: body.results,
    error: body.error,
  };
}

export async function loadGroupMemberDisplays(larkAppId: string, chatId: string): Promise<GroupMemberDisplay[]> {
  const data = await requestJson(`/api/groups/${encodeURIComponent(larkAppId)}/${encodeURIComponent(chatId)}/members-display`);
  if (!Array.isArray(data?.members)) throw new Error('invalid_member_roster');
  return data.members;
}

export async function loadProfileEntry(profileId: string, larkAppId: string): Promise<RoleProfileEntryData> {
  const r = await fetch(`/api/role-profiles/${encodeURIComponent(profileId)}/${encodeURIComponent(larkAppId)}`);
  return readJson(r) as Promise<RoleProfileEntryData>;
}

export async function saveProfileEntry(profileId: string, larkAppId: string, content: string): Promise<boolean> {
  const r = await fetch(`/api/role-profiles/${encodeURIComponent(profileId)}/${encodeURIComponent(larkAppId)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content, allowEmpty: true }),
  });
  return r.ok;
}

export async function deleteProfileEntry(profileId: string, larkAppId: string): Promise<boolean> {
  const r = await fetch(`/api/role-profiles/${encodeURIComponent(profileId)}/${encodeURIComponent(larkAppId)}`, { method: 'DELETE' });
  return r.ok;
}

export async function loadRoleProfileContext(groups: GroupInfo[], profiles: RoleProfileSummary[]): Promise<RoleProfileContext> {
  const detailPairs = await Promise.all(profiles.map(async profile => {
    try {
      const r = await fetch(`/api/role-profiles/${encodeURIComponent(profile.profileId)}`);
      const body = await readJson(r);
      return [profile.profileId, Array.isArray(body.entries) ? body.entries as RoleProfileEntryLike[] : []] as const;
    } catch {
      return [profile.profileId, [] as RoleProfileEntryLike[]] as const;
    }
  }));

  const seen = new Set<string>();
  const roleTargets: Array<{ larkAppId: string; chatId: string }> = [];
  for (const group of groups) {
    for (const bot of group.memberBots) {
      if (!bot.inChat || !bot.hasRole) continue;
      const key = roleKey(bot.larkAppId, group.chatId);
      if (seen.has(key)) continue;
      seen.add(key);
      roleTargets.push({ larkAppId: bot.larkAppId, chatId: group.chatId });
    }
  }
  const nextEffectiveRoles = await loadEffectiveRoleMap(roleTargets);

  return {
    entriesByProfile: new Map(detailPairs),
    effectiveRolesByBot: nextEffectiveRoles,
  };
}

export async function applyRoleProfile(input: {
  profileId: string;
  chatId: string;
  larkAppId: string;
  force: boolean;
  preview: boolean;
}): Promise<RoleProfileApplyResult> {
  const r = await fetch(`/api/role-profiles/${encodeURIComponent(input.profileId)}/apply`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      chatId: input.chatId,
      larkAppId: input.larkAppId,
      force: input.force,
      preview: input.preview,
    }),
  });
  const body = await readJson(r);
  return {
    larkAppId: input.larkAppId,
    ok: r.ok && body.ok !== false,
    status: r.status,
    error: body.error,
    wouldRefuse: body.wouldRefuse,
  };
}

export async function saveReplyPrivately(larkAppId: string, chatId: string, settings: { replyPrivately?: boolean; privateReplyNotice?: string }): Promise<boolean> {
  const r = await fetch(`/api/roles/${encodeURIComponent(larkAppId)}/${encodeURIComponent(chatId)}`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(settings),
  });
  return r.ok;
}
