import type React from 'react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { FieldTitle, ToggleRow } from './dashboard-components.js';
import { ModalDialog } from './modal-dialog.js';
import { ReactionEmojiField } from './reaction-emoji-field.js';
import { resolveSubstituteTarget, type SubstituteTargetResolution } from './substitute-target-api.js';
import { useDashboardLocale, useT } from './react-hooks.js';
import type { SubstituteTarget } from '../../bot-registry.js';
import { feishuReactionDocsUrl } from '../../core/feishu-reaction-emojis.js';
import {
  DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE,
  DEFAULT_NATIVE_P2P_DONE_REACTION_EMOJI,
  DEFAULT_NATIVE_P2P_REACTION_EMOJI,
  DEFAULT_PERSONAL_SUBSTITUTE_TRIGGER_PREFIXES,
  PERSONAL_SUBSTITUTE_OWNER_PRESENCE_MAX_MINUTES,
  PERSONAL_SUBSTITUTE_PREFIX_MAX,
  PERSONAL_SUBSTITUTE_PROMPT_MAX,
  PERSONAL_SUBSTITUTE_REACTION_EMOJI_RE,
  isPersonalSubstituteInboundTransport,
  isPersonalSubstituteDmReplyMode,
  isPersonalSubstituteReplyFormat,
  DEFAULT_PERSONAL_SUBSTITUTE_REPLY_FORMAT,
  DEFAULT_PROGRESS_REMINDER_SEC,
  MAX_PROGRESS_REMINDER_SEC,
  validProgressReminderSec,
  hasFixedSelfChatSignature,
  unprefixedPluginError,
  parsePersonalSubstitutePrefixText,
  personalSubstituteNativeGroupActive,
  personalSubstituteNativeP2pActive,
  personalSubstituteNativeP2pOwner,
  validatePersonalSubstituteCommandConflicts,
  validPersonalSubstituteHours,
  validatePersonalSubstitutePrefixText,
  type PersonalSubstituteGlobalConfig,
} from '../../core/personal-substitute-config.js';
import { inboundPolicy, personalSubstituteInboundRoute } from '../../core/personal-substitute-inbound-source.js';
import { normalizeOwnerSendSignature, OWNER_SEND_SIGNATURE_MAX } from '../../core/owner-send-signature.js';
import type { LarkCapabilitiesProbe } from '../../platform/lark-capabilities-client.js';
import { botDefaultsHref } from './bot-defaults.js';
import { mergeVerifiedPersonalSubstituteOwnerUnionId } from '../personal-substitute-owner-identity.js';
import {
  applyGuestToolPolicyToPersonalSubstitute,
  loosensGuestAccess,
  widensPersonalSubstituteAudience,
  type GuestToolPolicy,
} from '../../core/guest-tool-policy.js';
import { PersonalSubstituteSenderIdentities } from './personal-substitute-sender-identities.js';

const GUEST_POLICY_TEXT_KEYS: Record<GuestToolPolicy, string> = {
  off: 'settings.personalSubstituteGuestPolicyOff',
  readonly: 'settings.personalSubstituteGuestPolicyReadonly',
};

export interface PersonalSubstituteBotOption {
  larkAppId: string;
  botName: string | null;
  cliId: string;
  online: boolean;
  legacyReplyAsOwner: boolean;
  readOnlySupported: boolean;
  guestToolPolicy?: import('../../core/guest-tool-policy.js').ResolvedGuestToolPolicy;
  sandbox?: string | boolean;
  ownerGroupFollow: { enabled: boolean };
  defaultOwnerTarget?: SubstituteTarget;
}

export type PersonalSubstituteSaveConfig = Omit<PersonalSubstituteGlobalConfig, 'targetBotAppId' | 'dmReplyMode'> & {
  targetBotAppId: string | null;
  confirmAccessExpansion?: true;
  dmReplyMode?: PersonalSubstituteGlobalConfig['dmReplyMode'] | null;
};

export type PersonalSubstituteSettingsValue = Required<Omit<
  PersonalSubstituteGlobalConfig,
  'targetBotAppId' | 'dutyMode' | 'activeHours' | 'nativeP2pEpoch' | 'nativeGroupEpoch' | 'inboundTransport' | 'dmReplyMode' | 'effectiveGuestToolPolicy' | 'legacyUniqueOwnerRequired'
>> & {
  dmReplyMode?: PersonalSubstituteGlobalConfig['dmReplyMode'] | null;
  inboundTransport?: PersonalSubstituteGlobalConfig['inboundTransport'];
  activeHours?: PersonalSubstituteGlobalConfig['activeHours'];
  revision?: string;
  targetBotAppId: string | null;
  dutyMode: {
    enabled: boolean;
    until?: number;
    allowMentionWithoutPrefix: boolean;
    allowDmWithoutPrefix: boolean;
  };
  botOptions: PersonalSubstituteBotOption[];
  defaultOwnerTarget: SubstituteTarget | null;
  legacyOwnerBotAppIds: string[];
};

export type PersonalSubstituteBridgeStatusEntry = {
  pluginId: string;
  displayName?: string;
  ready: boolean;
  authenticated: boolean;
  capabilities: string[];
  policy?: import('../../core/plugins/im-user-bridge/protocol.js').ImUserBridgeInboundPolicy;
  dashboardRoute?: string;
  reason?: string;
  detail?: string;
  user?: { name?: string };
};

type BridgeStatus = {
  kind: 'idle' | 'checking' | 'ready' | 'degraded' | 'unavailable';
  count: number;
  inboundCount: number;
  bridges: PersonalSubstituteBridgeStatusEntry[];
};

type PlatformStatus = {
  kind: 'idle' | 'checking' | 'ready' | 'unavailable';
  key?: string;
  ownerIdentityComplete?: boolean;
  probe?: LarkCapabilitiesProbe;
};

type NativeOAuthScopeStatus = {
  state?: string;
  requiredScopes: string[];
  grantedScopes: string[];
  missingScopes: string[];
};

type NativeP2pStatus = NativeOAuthScopeStatus & {
  kind: 'idle' | 'checking' | 'ready' | 'unavailable';
  key?: string;
  group?: NativeOAuthScopeStatus;
};

type NativeP2pAuthorization = { authUrl: string; expiresAt?: number } | null;

type MigrationStatus = {
  kind: 'pending' | 'success' | 'partial' | 'error';
  failedBotAppIds?: string[];
  detail?: string;
} | null;

const TARGET_ID_FIELDS = ['openId', 'userId', 'unionId', 'email', 'appId'] as const;
type TargetIdField = typeof TARGET_ID_FIELDS[number];

function stringList(raw: unknown, fallback: string[] = []): string[] {
  if (!Array.isArray(raw)) return [...fallback];
  return raw.filter((value): value is string => typeof value === 'string');
}

function parseTargets(raw: unknown): SubstituteTarget[] {
  if (!Array.isArray(raw)) return [];
  const targets: SubstituteTarget[] = [];
  for (const value of raw) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const source = value as Record<string, unknown>;
    const target: SubstituteTarget = {};
    for (const field of [...TARGET_ID_FIELDS, 'name', 'avatarUrl'] as const) {
      if (typeof source[field] === 'string') target[field] = source[field] as string;
    }
    if (TARGET_ID_FIELDS.some(field => !!target[field]?.trim())) targets.push(target);
  }
  return targets;
}

function parseBotOptions(raw: unknown): PersonalSubstituteBotOption[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((value): PersonalSubstituteBotOption[] => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    const source = value as Record<string, unknown>;
    if (typeof source.larkAppId !== 'string' || !source.larkAppId) return [];
    const defaultOwnerTarget = parseTargets([source.defaultOwnerTarget])[0];
    return [{
      larkAppId: source.larkAppId,
      botName: typeof source.botName === 'string' ? source.botName : null,
      cliId: typeof source.cliId === 'string' ? source.cliId : '',
      online: source.online === true,
      legacyReplyAsOwner: source.legacyReplyAsOwner === true,
      readOnlySupported: source.readOnlySupported === true,
      ...(source.guestToolPolicy && typeof source.guestToolPolicy === 'object'
        && ['off', 'readonly'].includes((source.guestToolPolicy as Record<string, unknown>).mode as string)
        ? { guestToolPolicy: {
            mode: (source.guestToolPolicy as Record<string, unknown>).mode as GuestToolPolicy,
            source: ['configured', 'legacy-substitute', 'legacy-sandbox', 'default'].includes(String((source.guestToolPolicy as Record<string, unknown>).source))
              ? (source.guestToolPolicy as Record<string, unknown>).source as 'configured' | 'legacy-substitute' | 'legacy-sandbox' | 'default'
              : 'default',
          } }
        : {}),
      ...(typeof source.sandbox === 'string' || typeof source.sandbox === 'boolean' ? { sandbox: source.sandbox } : {}),
      ownerGroupFollow: {
        enabled: !!source.ownerGroupFollow
          && typeof source.ownerGroupFollow === 'object'
          && (source.ownerGroupFollow as Record<string, unknown>).enabled === true,
      },
      ...(defaultOwnerTarget ? { defaultOwnerTarget } : {}),
    }];
  });
}

export function parsePersonalSubstitutePlatformProbe(raw: unknown): LarkCapabilitiesProbe | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.bound !== 'boolean' || typeof value.endpointDeployed !== 'boolean'
      || typeof value.sendAsUserSupported !== 'boolean'
      || typeof value.larkUserScopesStatus !== 'string'
      || typeof value.userAuthorizedSendAsUser !== 'boolean') return null;
  return {
    bound: value.bound,
    endpointDeployed: value.endpointDeployed,
    sendAsUserSupported: value.sendAsUserSupported,
    larkUserScopesStatus: value.larkUserScopesStatus,
    ...(typeof value.larkUserScopesError === 'string' ? { larkUserScopesError: value.larkUserScopesError } : {}),
    userAuthorizedSendAsUser: value.userAuthorizedSendAsUser,
    readGroupAsUserSupported: value.readGroupAsUserSupported === true,
    readP2pAsUserSupported: value.readP2pAsUserSupported === true,
    ...(typeof value.platformCredentialsUrl === 'string' ? { platformCredentialsUrl: value.platformCredentialsUrl } : {}),
    ...(typeof value.reason === 'string' ? { reason: value.reason as LarkCapabilitiesProbe['reason'] } : {}),
    ...(typeof value.status === 'number' ? { status: value.status } : {}),
  };
}

/** Friendly, fully editable projection of the machine-wide policy. Runtime-only
 * bot metadata stays beside (never inside) the payload returned for saving. */
export function parsePersonalSubstituteSettings(raw: unknown): PersonalSubstituteSettingsValue {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
  const duty = source.dutyMode && typeof source.dutyMode === 'object' && !Array.isArray(source.dutyMode)
    ? source.dutyMode as Record<string, unknown>
    : {};
  const ownerPresence = source.ownerPresencePauseMinutes;
  const legacyTriggerPrefixes = stringList(source.triggerPrefixes, [...DEFAULT_PERSONAL_SUBSTITUTE_TRIGGER_PREFIXES]);
  return {
    enabled: source.enabled === true,
    transport: source.transport === 'platform' ? 'platform' : 'plugin',
    ...(isPersonalSubstituteInboundTransport(source.inboundTransport) ? { inboundTransport: source.inboundTransport } : {}),
    targetBotAppId: typeof source.targetBotAppId === 'string' && source.targetBotAppId.trim()
      ? source.targetBotAppId.trim()
      : null,
    enableGroup: source.enableGroup !== false,
    ...(validPersonalSubstituteHours(source.activeHours) ? { activeHours: source.activeHours } : {}),
    enableDm: source.enableDm !== false,
    chatScope: source.chatScope === 'allowlist' || source.chatScope === 'blocklist' ? source.chatScope : 'all',
    chats: stringList(source.chats),
    alwaysOnChats: stringList(source.alwaysOnChats),
    ownerBangChats: stringList(source.ownerBangChats),
    revision: typeof source.revision === 'string' ? source.revision : undefined,
    excludedChats: stringList(source.excludedChats),
    allowExternal: source.allowExternal === true,
    targets: parseTargets(source.targets),
    ...(isPersonalSubstituteDmReplyMode(source.dmReplyMode) ? { dmReplyMode: source.dmReplyMode } : {}),
    replyMode: source.replyMode === 'thread' ? 'thread' : 'quote',
    progressReminderSec: validProgressReminderSec(source.progressReminderSec) ? source.progressReminderSec : DEFAULT_PROGRESS_REMINDER_SEC,
    replyFormat: isPersonalSubstituteReplyFormat(source.replyFormat) ? source.replyFormat : DEFAULT_PERSONAL_SUBSTITUTE_REPLY_FORMAT,
    disableControlCard: source.disableControlCard === true,
    ownerDmStreamingCard: source.ownerDmStreamingCard !== false && source.disableControlCard !== true,
    requireMention: source.requireMention !== false,
    triggerPrefixes: legacyTriggerPrefixes,
    groupTriggerPrefixes: stringList(source.groupTriggerPrefixes, legacyTriggerPrefixes),
    dmTriggerPrefixes: stringList(source.dmTriggerPrefixes, legacyTriggerPrefixes),
    groupRequirePrefix: source.groupRequirePrefix !== false,
    dmRequirePrefix: source.dmRequirePrefix !== false,
    nativeP2pEnabled: source.nativeP2pEnabled === true,
    nativeP2pReactionReceipts: source.nativeP2pReactionReceipts !== false,
    nativeP2pReactionEmoji: typeof source.nativeP2pReactionEmoji === 'string' && source.nativeP2pReactionEmoji.trim()
      ? source.nativeP2pReactionEmoji.trim() : DEFAULT_NATIVE_P2P_REACTION_EMOJI,
    nativeP2pDoneReactionEmoji: typeof source.nativeP2pDoneReactionEmoji === 'string'
      ? source.nativeP2pDoneReactionEmoji.trim() : DEFAULT_NATIVE_P2P_DONE_REACTION_EMOJI,
    keywords: stringList(source.keywords),
    trustedSenderOpenIds: stringList(source.trustedSenderOpenIds),
    ignoredSenderOpenIds: stringList(source.ignoredSenderOpenIds),
    ignoreMentionsBetweenTargets: source.ignoreMentionsBetweenTargets === true,
    dutyMode: {
      enabled: duty.enabled === true,
      ...(Number.isSafeInteger(duty.until) && (duty.until as number) >= 0 ? { until: duty.until as number } : {}),
      allowMentionWithoutPrefix: duty.allowMentionWithoutPrefix !== false,
      allowDmWithoutPrefix: duty.allowDmWithoutPrefix === true,
    },
    ownerPresencePauseMinutes: Number.isSafeInteger(ownerPresence)
      && (ownerPresence as number) >= 0
      && (ownerPresence as number) <= PERSONAL_SUBSTITUTE_OWNER_PRESENCE_MAX_MINUTES
      ? ownerPresence as number
      : 0,
    explicitPrefixBypassesPresencePause: source.explicitPrefixBypassesPresencePause !== false,
    pauseCommand: typeof source.pauseCommand === 'string' ? source.pauseCommand : '',
    resumeCommand: typeof source.resumeCommand === 'string' ? source.resumeCommand : '',
    customPrompt: typeof source.customPrompt === 'string' ? source.customPrompt : '',
    ownerSendSignature: typeof source.ownerSendSignature === 'string'
      ? source.ownerSendSignature
      : DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE,
    readOnlyTools: source.readOnlyTools !== false,
    botOptions: parseBotOptions(source.botOptions),
    defaultOwnerTarget: parseTargets([source.defaultOwnerTarget])[0] ?? null,
    legacyOwnerBotAppIds: stringList(source.legacyOwnerBotAppIds).filter(Boolean),
  };
}

function normalizedList(values: string[]): string[] {
  return [...new Set(values
    .flatMap(value => value.split(/[\r\n,，;；]+/u))
    .map(value => value.trim())
    .filter(Boolean))];
}

function normalizedTargets(targets: SubstituteTarget[]): SubstituteTarget[] {
  return targets.flatMap((source): SubstituteTarget[] => {
    const target: SubstituteTarget = {};
    for (const field of [...TARGET_ID_FIELDS, 'name', 'avatarUrl'] as const) {
      const value = source[field]?.trim();
      if (value) target[field] = value;
    }
    return TARGET_ID_FIELDS.some(field => !!target[field]) ? [target] : [];
  });
}

/** Build the complete known config. Null targets and blank command overrides
 * are intentional wire values: the settings writer removes those persisted
 * fields after merging, so omission would incorrectly retain the old value. */
function activeHoursForSave(
  hours: NonNullable<PersonalSubstituteSettingsValue['activeHours']>,
): NonNullable<PersonalSubstituteSaveConfig['activeHours']> {
  return {
    enabled: hours.enabled,
    start: hours.start,
    end: hours.end,
    ...(hours.weekendAllDay !== undefined ? { weekendAllDay: hours.weekendAllDay } : {}),
    ...(hours.additional?.length ? {
      additional: hours.additional.map(({ start, end }) => ({ start, end })),
    } : {}),
  };
}

export function personalSubstituteConfigForSave(
  value: PersonalSubstituteSettingsValue,
  ownerPresencePauseMinutes = value.ownerPresencePauseMinutes,
): PersonalSubstituteSaveConfig {
  return {
    enabled: value.enabled,
    transport: value.transport,
    ...(value.inboundTransport ? { inboundTransport: value.inboundTransport } : {}),
    targetBotAppId: value.targetBotAppId,
    enableGroup: value.enableGroup,
    ...(value.activeHours && { activeHours: activeHoursForSave(value.activeHours) }),
    enableDm: value.enableDm,
    chatScope: value.chatScope,
    chats: normalizedList(value.chats),
    alwaysOnChats: normalizedList(value.alwaysOnChats),
    ownerBangChats: normalizedList(value.ownerBangChats),
    excludedChats: normalizedList(value.excludedChats),
    allowExternal: value.allowExternal,
    targets: normalizedTargets(value.targets),
    replyMode: value.replyMode,
    replyFormat: value.replyFormat,
    progressReminderSec: value.progressReminderSec,
    ...(value.dmReplyMode !== undefined ? { dmReplyMode: value.dmReplyMode } : {}),
    disableControlCard: value.disableControlCard,
    ownerDmStreamingCard: value.ownerDmStreamingCard,
    requireMention: value.requireMention,
    triggerPrefixes: parsePersonalSubstitutePrefixText(value.triggerPrefixes.join('\n')),
    groupTriggerPrefixes: parsePersonalSubstitutePrefixText(value.groupTriggerPrefixes.join('\n')),
    dmTriggerPrefixes: parsePersonalSubstitutePrefixText(value.dmTriggerPrefixes.join('\n')),
    groupRequirePrefix: value.groupRequirePrefix,
    dmRequirePrefix: value.dmRequirePrefix,
    nativeP2pEnabled: value.nativeP2pEnabled,
    nativeP2pReactionReceipts: value.nativeP2pReactionReceipts,
    nativeP2pReactionEmoji: value.nativeP2pReactionEmoji.trim() || DEFAULT_NATIVE_P2P_REACTION_EMOJI,
    nativeP2pDoneReactionEmoji: value.nativeP2pDoneReactionEmoji.trim(),
    keywords: normalizedList(value.keywords),
    trustedSenderOpenIds: normalizedList(value.trustedSenderOpenIds),
    ignoredSenderOpenIds: normalizedList(value.ignoredSenderOpenIds),
    ignoreMentionsBetweenTargets: value.ignoreMentionsBetweenTargets,
    dutyMode: {
      enabled: value.dutyMode.enabled,
      ...(value.dutyMode.until !== undefined ? { until: value.dutyMode.until } : {}),
      allowMentionWithoutPrefix: value.dutyMode.allowMentionWithoutPrefix,
      allowDmWithoutPrefix: value.dutyMode.allowDmWithoutPrefix,
    },
    ownerPresencePauseMinutes,
    explicitPrefixBypassesPresencePause: value.explicitPrefixBypassesPresencePause,
    pauseCommand: value.pauseCommand.trim(),
    resumeCommand: value.resumeCommand.trim(),
    customPrompt: value.customPrompt,
    ownerSendSignature: normalizeOwnerSendSignature(value.ownerSendSignature),
    readOnlyTools: value.readOnlyTools,
  };
}

function targetIdField(target: SubstituteTarget): TargetIdField {
  // Preserve the user's editable resolver input across a save/reload. Otherwise
  // an email + resolved openId row would appear to bounce back to Open ID.
  if (target.email?.trim()) return 'email';
  if (target.appId?.trim()) return 'appId';
  return TARGET_ID_FIELDS.find(field => !!target[field]?.trim()) ?? 'openId';
}

type OwnerDefaultSource = 'bot' | 'deployment';
type TargetRowResolution = {
  ok: boolean;
  name?: string;
  avatarUrl?: string;
  appId?: string;
  reason?: SubstituteTargetResolution['reason'];
  detail?: string;
};
type PersonalSubstituteTargetRow = {
  key: number;
  idField: TargetIdField;
  idValue: string;
  name: string;
  persisted: SubstituteTarget;
  originalIdField?: TargetIdField;
  autoOwnerSource?: OwnerDefaultSource;
  /** Refresh started but has not confirmed this automatic identity yet. */
  autoOwnerInvalid?: boolean;
  resolving?: boolean;
  resolution?: TargetRowResolution;
};

function defaultOwnerFor(
  value: PersonalSubstituteSettingsValue,
  targetBotAppId: string | null = value.targetBotAppId,
): { target: SubstituteTarget; source: OwnerDefaultSource } | null {
  if (!targetBotAppId) return null;
  const bot = value.botOptions.find(option => option.larkAppId === targetBotAppId);
  if (bot?.defaultOwnerTarget) return { target: bot.defaultOwnerTarget, source: 'bot' };
  return value.defaultOwnerTarget ? { target: value.defaultOwnerTarget, source: 'deployment' } : null;
}

function autoOwnerKey(targetBotAppId: string, target: SubstituteTarget): string {
  return `${targetBotAppId}\0${TARGET_ID_FIELDS.map(field => target[field]?.trim() ?? '').join('\0')}`;
}

function sameTargetIdentity(target: SubstituteTarget, defaultTarget: SubstituteTarget): boolean {
  const exact = TARGET_ID_FIELDS.every(field =>
    (target[field]?.trim() ?? '') === (defaultTarget[field]?.trim() ?? ''));
  if (exact) return true;
  // Resolving an automatic unionId adds its app-scoped openId. Conversely,
  // resolving a declared openId+unionId pair may retain only the openId. Keep
  // that row marked automatic across the save response, but never ignore a
  // conflicting identifier or an unrelated App ID / email / userId.
  if (target.appId || target.email || target.userId) return false;
  if (defaultTarget.unionId && target.unionId === defaultTarget.unionId) {
    return !defaultTarget.openId || !target.openId || target.openId === defaultTarget.openId;
  }
  if (defaultTarget.openId && target.openId === defaultTarget.openId) {
    // A later target-Bot lookup may enrich an automatic Open-ID-only row with
    // the same person's Union ID. Keep that row automatic across save/retarget.
    return !defaultTarget.unionId || !target.unionId || target.unionId === defaultTarget.unionId;
  }
  return false;
}

/** Convert one stable editor row to the persisted identity. Editing the selected
 * field drops every previously resolved person ID/avatar until the new value is
 * resolved; otherwise a changed email could silently save the previous owner. */
function targetForRow(row: PersonalSubstituteTargetRow): SubstituteTarget | null {
  const idValue = row.idValue.trim();
  if (!idValue) return null;
  const name = row.name.trim();
  if (row.idField === 'appId') return { appId: idValue, ...(name ? { name } : {}) };
  const idEdited = row.persisted[row.idField]?.trim() !== idValue
    || (row.originalIdField !== undefined && row.originalIdField !== row.idField);
  const target: SubstituteTarget = idEdited ? {} : { ...row.persisted };
  if (idEdited) {
    for (const field of TARGET_ID_FIELDS) delete target[field];
    delete target.avatarUrl;
  }
  target[row.idField] = idValue;
  if (name) target.name = name;
  else delete target.name;
  return target;
}

function dateTimeLocalValue(epoch?: number): string {
  if (epoch === undefined) return '';
  const date = new Date(epoch);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function listText(values: string[]): string {
  return values.join('\n');
}

export function retargetPersonalSubstituteSettings(
  value: PersonalSubstituteSettingsValue,
  targetBotAppId: string | null,
): PersonalSubstituteSettingsValue {
  const previousDefault = defaultOwnerFor(value);
  // Automatic ownership is a ROW property, not a property of the whole list.
  // Remove only the old automatic row even when the user appended other people;
  // otherwise its portable unionId would incorrectly survive into the new Bot.
  const hadAutomaticOwner = value.targets.some(target =>
    !!previousDefault && sameTargetIdentity(target, previousDefault.target));
  const targets = value.targets.flatMap(target => {
    if (previousDefault && sameTargetIdentity(target, previousDefault.target)) return [];
    const next = { ...target };
    delete next.openId;
    // union/user/email identities can be revalidated in the target app. A row
    // whose only authority was the old app's Open ID must not survive a switch.
    return TARGET_ID_FIELDS.some(field => !!next[field]?.trim()) ? [next] : [];
  });
  const next = {
    ...value,
    targetBotAppId,
    targets,
    trustedSenderOpenIds: [],
    ignoredSenderOpenIds: [],
  };
  const nextDefault = defaultOwnerFor(next);
  if ((hadAutomaticOwner || targets.length === 0) && nextDefault) {
    next.targets = [{ ...nextDefault.target }, ...targets];
  }
  return next;
}

export function PersonalSubstituteSettingsEditor(props: {
  value: PersonalSubstituteSettingsValue;
  disabled: boolean;
  saving: boolean;
  onSave(config: Omit<PersonalSubstituteSaveConfig, 'inboundTransport' | 'nativeP2pReactionEmoji'> & {
    dmReplyMode?: PersonalSubstituteGlobalConfig['dmReplyMode'] | null;
    inboundTransport?: PersonalSubstituteGlobalConfig['inboundTransport'] | null;
    nativeP2pReactionEmoji?: string | null;
    revision?: string;
  }): Promise<void> | void;
  /** Applies the authoritative settings document returned by migration. */
  onMigrationComplete?(settings: unknown): void;
}) {
  const tr = useT();
  const locale = useDashboardLocale();
  const [base, setBase] = useState(props.value);
  const [draft, setDraft] = useState<PersonalSubstituteSettingsValue>(props.value);
  const targetSequence = useRef(0);
  const resolveEpochs = useRef(new Map<number, number>());
  const resolutionInFlight = useRef(new Map<number, string>());
  const ownerRefreshEpoch = useRef(0);
  const invalidAutoOwners = useRef(new Set<string>());
  const [targetRows, setTargetRows] = useState<PersonalSubstituteTargetRow[]>(() => rowsFromValue(props.value));
  const targetRowsRef = useRef(targetRows);
  targetRowsRef.current = targetRows;
  const [ownerRefresh, setOwnerRefresh] = useState<{ kind: 'idle' | 'refreshing' | 'error'; detail?: string }>({ kind: 'idle' });
  const selectedTargetRef = useRef(props.value.targetBotAppId);
  selectedTargetRef.current = draft.targetBotAppId;
  const [presenceDraft, setPresenceDraft] = useState(String(props.value.ownerPresencePauseMinutes));
  const [bridge, setBridge] = useState<BridgeStatus>({ kind: 'idle', count: 0, inboundCount: 0, bridges: [] });
  const [platform, setPlatform] = useState<PlatformStatus>({ kind: 'idle' });
  const [platformRefreshToken, setPlatformRefreshToken] = useState(0);
  const [nativeP2p, setNativeP2p] = useState<NativeP2pStatus>({
    kind: 'idle', requiredScopes: [], grantedScopes: [], missingScopes: [],
  });
  const [nativeP2pRefreshToken, setNativeP2pRefreshToken] = useState(0);
  const [nativeAuthorization, setNativeAuthorization] = useState<NativeP2pAuthorization>(null);
  const [nativeAuthorizationPending, setNativeAuthorizationPending] = useState(false);
  const [authorizationReturnPending, setAuthorizationReturnPending] = useState(false);
  const autoUnionResolutionAttempts = useRef(new Set<string>());
  const autoUnionResolutionTarget = useRef<string | null>(null);
  const autoUnionResolutionOnline = useRef(false);
  const [migration, setMigration] = useState<MigrationStatus>(null);
  const [migrationPolicyEdited, setMigrationPolicyEdited] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // Reset/authoritative reload remounts both picker trees, invalidating every
  // in-flight lookup through their unmount cleanup instead of reviving a draft.
  const [senderEditorEpoch, setSenderEditorEpoch] = useState(0);
  const advancedTitleId = useId();
  const advancedDescriptionId = useId();
  const advancedDialogId = useId();

  function makeTargetRow(target: SubstituteTarget, autoOwnerSource?: OwnerDefaultSource): PersonalSubstituteTargetRow {
    const idField = targetIdField(target);
    const hasResolvedIdentity = !!(target.openId || target.userId || target.unionId || target.appId);
    return {
      key: ++targetSequence.current,
      idField,
      idValue: target[idField] ?? '',
      name: target.name ?? '',
      persisted: { ...target },
      originalIdField: idField,
      autoOwnerSource,
      ...(hasResolvedIdentity && (target.name || target.avatarUrl)
        ? { resolution: { ok: true, name: target.name, avatarUrl: target.avatarUrl, appId: target.appId } }
        : {}),
    };
  }

  function rowsFromValue(value: PersonalSubstituteSettingsValue): PersonalSubstituteTargetRow[] {
    const owner = defaultOwnerFor(value);
    const targets = value.targets.length ? value.targets : owner ? [owner.target] : [];
    return targets.map(target => {
      const autoOwnerSource = owner && sameTargetIdentity(target, owner.target) ? owner.source : undefined;
      const row = makeTargetRow(target, autoOwnerSource);
      if (autoOwnerSource && value.targetBotAppId && owner) {
        const rowInvalid = invalidAutoOwners.current.has(autoOwnerKey(value.targetBotAppId, target));
        const defaultInvalid = invalidAutoOwners.current.has(autoOwnerKey(value.targetBotAppId, owner.target));
        if (rowInvalid || defaultInvalid) row.autoOwnerInvalid = true;
      }
      return row;
    });
  }

  function invalidateAutoOwners(rows: PersonalSubstituteTargetRow[]): PersonalSubstituteTargetRow[] {
    return rows.map(row => row.autoOwnerSource ? { ...row, autoOwnerInvalid: true } : row);
  }

  function updateTargetRows(update: (rows: PersonalSubstituteTargetRow[]) => PersonalSubstituteTargetRow[]): void {
    // Any explicit row edit wins over an older owner refresh. In particular, a
    // delete must not be undone by a response that was already in flight.
    ownerRefreshEpoch.current += 1;
    setOwnerRefresh({ kind: 'idle' });
    setMigrationPolicyEdited(true);
    setTargetRows(update);
  }


  const platformOwnerUnionIds = targetRows.map(row => targetForRow(row)?.unionId?.trim() ?? '');
  const nativeP2pOwner = personalSubstituteNativeP2pOwner({
    targets: targetRows.flatMap(row => {
      const target = targetForRow(row);
      return target ? [target] : [];
    }),
  });
  const nativeP2pOwnerOpenId = nativeP2pOwner?.openId ?? '';
  const nativeP2pActive = personalSubstituteNativeP2pActive(draft);
  const nativeGroupActive = personalSubstituteNativeGroupActive(draft);
  const nativeOAuthActive = nativeP2pActive || nativeGroupActive;
  const baseDefaultOwner = defaultOwnerFor(base);
  const baseNativeOwner = personalSubstituteNativeP2pOwner({
    targets: base.targets.length ? base.targets : baseDefaultOwner ? [baseDefaultOwner.target] : [],
  });
  const nativeOAuthContextDirty = draft.transport !== base.transport
    || draft.targetBotAppId !== base.targetBotAppId
    || nativeP2pOwnerOpenId !== (baseNativeOwner?.openId ?? '');
  const platformOwnerUnionKey = JSON.stringify(platformOwnerUnionIds);
  const automaticOwnerResolutionKey = JSON.stringify(targetRows.map(row => {
    const target = targetForRow(row);
    return [row.key, row.autoOwnerSource, target?.openId ?? '', target?.unionId ?? '', row.resolving === true];
  }));

  const policySummary = (p: NonNullable<PersonalSubstituteBridgeStatusEntry['policy']>) => {
    if (draft.allowExternal) return tr('settings.personalSubstitutePluginPolicyUnsynced');
    const rule = (words: string[], required?: boolean) => {
      const shared = words.filter(word => !p.triggerPrefixes.length || p.triggerPrefixes.includes(word));
      if (p.triggerPrefixes.length && !shared.length) return undefined;
      if (!p.triggerPrefixes.length && !required) return [...shared, tr('settings.personalSubstitutePrefixOptional')].join(', ');
      return shared.join(', ');
    };
    const groupPrefixes = rule(requested.groupTriggerPrefixes ?? requested.triggerPrefixes, requested.groupRequirePrefix);
    const dmPrefixes = rule(requested.dmTriggerPrefixes ?? requested.triggerPrefixes, requested.dmRequirePrefix);
    let group = requested.groupScope === 'all_internal' ? p.groupScope : requested.groupScope;
    let dm = requested.dmScope;
    if (dm === 'all_internal_human') dm = p.dmScope;
    if (dm === 'owner_self_only' && !p.hasSelfChat) dm = 'disabled';
    if (!groupPrefixes) group = 'disabled';
    if (!dmPrefixes || (dm === 'owner_self_only' && !requested.dmRequirePrefix
        && !hasFixedSelfChatSignature(candidate))) dm = 'disabled';
    return tr('settings.personalSubstitutePluginPolicy', {
      core: [requested.groupScope, requested.dmScope].join(' / '),
      plugin: [p.groupScope, p.dmScope].join(' / '), count: p.excludedCount,
      effective: [group, dm].join(' / '), groupPrefixes: groupPrefixes ?? '—', dmPrefixes: dmPrefixes ?? '—',
    });
  };
  const policyWarning = (plugin: PersonalSubstituteBridgeStatusEntry) => {
    const p = plugin.policy;
    if (!plugin.capabilities.includes('inbound')) return false;
    if (!p || draft.allowExternal) return true;
    return (requested.dmScope === 'all_internal_human' && p.dmScope !== requested.dmScope)
      || (requested.groupScope === 'all_internal' && p.groupScope !== requested.groupScope)
      || (p.triggerPrefixes.length > 0 && ((!requested.groupRequirePrefix && requested.groupScope !== 'disabled')
        || (!requested.dmRequirePrefix && candidate.enableDm)
        || requested.triggerPrefixes.some(prefix => !p.triggerPrefixes.includes(prefix))));
  };
  const pluginInbound = personalSubstituteInboundRoute(draft, 'group') === 'plugin'
    || personalSubstituteInboundRoute(draft, 'p2p') === 'plugin';
  const dmInboundAvailable = draft.enableDm !== false
    && (nativeP2pActive || personalSubstituteInboundRoute(draft, 'p2p') === 'plugin');
  const independentInbound = draft.transport === 'platform' && pluginInbound;
  useEffect(() => {
    const targetBotAppId = draft.targetBotAppId;
    if (!targetBotAppId || (draft.transport !== 'plugin' && !pluginInbound)) {
      setBridge({ kind: 'idle', count: 0, inboundCount: 0, bridges: [] });
      return;
    }
    const controller = new AbortController();
    setBridge({ kind: 'checking', count: 0, inboundCount: 0, bridges: [] });
    void (async () => {
      try {
        const query = new URLSearchParams({ platform: 'lark', appId: targetBotAppId });
        const response = await fetch(`/api/im-user-bridge/status?${query}`, { cache: 'no-store', signal: controller.signal });
        const body = await response.json().catch(() => null) as {
          bridges?: Array<Partial<PersonalSubstituteBridgeStatusEntry>>;
        } | null;
        if (controller.signal.aborted) return;
        const rawBridges = response.ok && body && Array.isArray(body.bridges) ? body.bridges : [];
        const bridges = rawBridges.flatMap((item): PersonalSubstituteBridgeStatusEntry[] => typeof item.pluginId === 'string' && item.pluginId ? [{
              pluginId: item.pluginId,
              ...(typeof item.displayName === 'string' ? { displayName: item.displayName } : {}),
              ready: item.ready === true,
              authenticated: item.authenticated === true,
              capabilities: Array.isArray(item.capabilities) ? item.capabilities.filter((v): v is string => typeof v === 'string') : [],
              ...(item.policy && Array.isArray(item.policy.triggerPrefixes) ? { policy: item.policy } : {}),
              ...(typeof item.dashboardRoute === 'string' ? { dashboardRoute: item.dashboardRoute } : {}),
              ...(typeof item.reason === 'string' ? { reason: item.reason } : {}),
              ...(typeof item.detail === 'string' ? { detail: item.detail } : {}),
              ...(item.user && typeof item.user === 'object' && typeof item.user.name === 'string' ? { user: { name: item.user.name } } : {}),
            }] : []);
        const ready = rawBridges.filter(item => item.ready === true && item.authenticated === true && Array.isArray(item.capabilities));
        const sendBridges = ready.filter(item => item.capabilities?.includes('send'));
        const count = sendBridges.length;
        const inboundCount = (independentInbound ? ready : sendBridges).filter(item => item.capabilities?.includes('inbound')).length;
        setBridge({
          kind: independentInbound ? (inboundCount === 1 ? 'ready' : 'unavailable')
            : count === 0 ? 'unavailable' : pluginInbound && inboundCount !== 1 ? 'degraded' : 'ready',
          count,
          inboundCount,
          bridges,
        });
      } catch {
        if (!controller.signal.aborted) setBridge({ kind: 'unavailable', count: 0, inboundCount: 0, bridges: [] });
      }
    })();
    return () => controller.abort();
  }, [draft.targetBotAppId, draft.transport, pluginInbound, independentInbound]);

  useEffect(() => {
    const targetBotAppId = draft.targetBotAppId;
    if (!targetBotAppId || draft.transport !== 'platform') {
      setPlatform({ kind: 'idle' });
      setAuthorizationReturnPending(false);
      return;
    }
    const controller = new AbortController();
    const key = `${targetBotAppId}\0${platformOwnerUnionKey}`;
    setPlatform({ kind: 'checking', key });
    void (async () => {
      try {
        const query = new URLSearchParams({ appId: targetBotAppId });
        for (const unionId of platformOwnerUnionIds.length ? platformOwnerUnionIds : ['']) query.append('unionId', unionId);
        const response = await fetch(`/api/settings/personal-substitute/platform-status?${query}`, {
          cache: 'no-store', signal: controller.signal,
        });
        const body = await response.json().catch(() => null) as { platform?: unknown; ownerIdentityComplete?: unknown } | null;
        const probe = response.ok ? parsePersonalSubstitutePlatformProbe(body?.platform) : null;
        if (controller.signal.aborted) return;
        if (probe?.userAuthorizedSendAsUser) setAuthorizationReturnPending(false);
        setPlatform(probe ? { kind: 'ready', key, probe, ownerIdentityComplete: body?.ownerIdentityComplete === true } : { kind: 'unavailable', key });
      } catch {
        if (!controller.signal.aborted) setPlatform({ kind: 'unavailable', key });
      }
    })();
    return () => controller.abort();
  }, [draft.targetBotAppId, draft.transport, platformOwnerUnionKey, platformRefreshToken]);

  useEffect(() => {
    setNativeAuthorization(null);
    setNativeAuthorizationPending(false);
  }, [draft.targetBotAppId, nativeP2pOwnerOpenId, nativeOAuthActive, draft.transport, nativeOAuthContextDirty]);

  useEffect(() => {
    const targetBotAppId = draft.targetBotAppId;
    if (!nativeOAuthActive || nativeOAuthContextDirty || !targetBotAppId || !nativeP2pOwnerOpenId) {
      setNativeP2p({ kind: 'idle', requiredScopes: [], grantedScopes: [], missingScopes: [] });
      return;
    }
    const controller = new AbortController();
    const key = `${targetBotAppId}\0${nativeP2pOwnerOpenId}\0${draft.transport}`;
    setNativeP2p({ kind: 'checking', key, requiredScopes: [], grantedScopes: [], missingScopes: [] });
    void (async () => {
      try {
        const query = new URLSearchParams({ appId: targetBotAppId, openId: nativeP2pOwnerOpenId });
        const response = await fetch(`/api/settings/personal-substitute/private-bot-p2p-status?${query}`, {
          cache: 'no-store', signal: controller.signal,
        });
        const body = await response.json().catch(() => null) as Record<string, unknown> | null;
        if (controller.signal.aborted) return;
        const list = (value: unknown) => Array.isArray(value)
          ? value.filter((item): item is string => typeof item === 'string') : [];
        const rawGroup = body?.group;
        const group = rawGroup && typeof rawGroup === 'object' && !Array.isArray(rawGroup)
          ? rawGroup as Record<string, unknown> : null;
        const p2pReady = body?.ready === true;
        const groupReady = group?.ready === true;
        const authorizationReady = response.ok && body?.ok === true
          && (!nativeP2pActive || p2pReady) && (!nativeGroupActive || groupReady);
        setNativeP2p(response.ok && body?.ok === true ? {
          kind: 'ready', key,
          ...(typeof body.state === 'string' ? { state: body.state } : {}),
          requiredScopes: list(body.requiredScopes),
          grantedScopes: list(body.grantedScopes),
          missingScopes: list(body.missingScopes),
          ...(group ? { group: {
            ...(typeof group.state === 'string' ? { state: group.state } : {}),
            requiredScopes: list(group.requiredScopes),
            grantedScopes: list(group.grantedScopes),
            missingScopes: list(group.missingScopes),
          } } : {}),
        } : { kind: 'unavailable', key, requiredScopes: [], grantedScopes: [], missingScopes: [] });
        if (authorizationReady) setNativeAuthorizationPending(false);
      } catch {
        if (!controller.signal.aborted) {
          setNativeP2p({ kind: 'unavailable', key, requiredScopes: [], grantedScopes: [], missingScopes: [] });
        }
      }
    })();
    return () => controller.abort();
  }, [draft.targetBotAppId, nativeP2pOwnerOpenId, nativeOAuthActive, nativeP2pActive, nativeGroupActive, draft.transport, nativeOAuthContextDirty, nativeP2pRefreshToken]);

  useEffect(() => {
    if (!nativeAuthorizationPending || !nativeOAuthActive || nativeOAuthContextDirty) return;
    const recheck = () => setNativeP2pRefreshToken(token => token + 1);
    const timer = globalThis.setInterval(recheck, 1500);
    window.addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', recheck);
    return () => {
      globalThis.clearInterval(timer);
      window.removeEventListener('focus', recheck);
      document.removeEventListener('visibilitychange', recheck);
    };
  }, [nativeAuthorizationPending, nativeOAuthActive, nativeOAuthContextDirty]);

  useEffect(() => {
    if (!authorizationReturnPending || typeof window === 'undefined' || typeof document === 'undefined') return;
    let lastRequest = Number.NEGATIVE_INFINITY;
    const recheck = () => {
      if (document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastRequest < 500) return;
      lastRequest = now;
      setPlatformRefreshToken(token => token + 1);
    };
    window.addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', recheck);
    return () => {
      window.removeEventListener('focus', recheck);
      document.removeEventListener('visibilitychange', recheck);
    };
  }, [authorizationReturnPending]);

  const safeBaseProcessingEmoji = PERSONAL_SUBSTITUTE_REACTION_EMOJI_RE.test(base.nativeP2pReactionEmoji.trim())
    ? base.nativeP2pReactionEmoji.trim()
    : DEFAULT_NATIVE_P2P_REACTION_EMOJI;
  const safeBaseDoneEmoji = base.nativeP2pDoneReactionEmoji.trim() === ''
    || PERSONAL_SUBSTITUTE_REACTION_EMOJI_RE.test(base.nativeP2pDoneReactionEmoji.trim())
    ? base.nativeP2pDoneReactionEmoji.trim()
    : DEFAULT_NATIVE_P2P_DONE_REACTION_EMOJI;
  const patch = (value: Partial<PersonalSubstituteSettingsValue>) => {
    setMigrationPolicyEdited(true);
    setDraft(current => {
      const next = { ...current, ...value };
      // When reaction emoji inputs become hidden, revert any uncommitted
      // invalid draft back to the last valid saved value so hidden fields
      // neither deadlock saving nor resurface stale errors on re-enable.
      if (!(next.enabled && next.nativeP2pReactionReceipts)) {
        const proc = next.nativeP2pReactionEmoji.trim();
        if (proc !== '' && !PERSONAL_SUBSTITUTE_REACTION_EMOJI_RE.test(proc)) {
          next.nativeP2pReactionEmoji = safeBaseProcessingEmoji;
        }
        const done = next.nativeP2pDoneReactionEmoji.trim();
        if (done !== '' && !PERSONAL_SUBSTITUTE_REACTION_EMOJI_RE.test(done)) {
          next.nativeP2pDoneReactionEmoji = safeBaseDoneEmoji;
        }
      }
      return next;
    });
  };
  const patchDuty = (value: Partial<PersonalSubstituteSettingsValue['dutyMode']>) => {
    setMigrationPolicyEdited(true);
    setDraft(current => ({ ...current, dutyMode: { ...current.dutyMode, ...value } }));
  };
  const controlsDisabled = props.disabled || props.saving || migration?.kind === 'pending';
  const parsedPresence = /^\d+$/u.test(presenceDraft.trim()) ? Number(presenceDraft.trim()) : Number.NaN;
  const presenceValid = Number.isSafeInteger(parsedPresence)
    && parsedPresence >= 0 && parsedPresence <= PERSONAL_SUBSTITUTE_OWNER_PRESENCE_MAX_MINUTES;
  const reactionEmojiFieldsVisible = draft.enabled && draft.nativeP2pReactionReceipts;
  const processingEmojiTrimmed = draft.nativeP2pReactionEmoji.trim();
  const processingEmojiInvalid = processingEmojiTrimmed !== ''
    && !PERSONAL_SUBSTITUTE_REACTION_EMOJI_RE.test(processingEmojiTrimmed);
  const doneEmojiTrimmed = draft.nativeP2pDoneReactionEmoji.trim();
  const doneEmojiInvalid = doneEmojiTrimmed !== ''
    && !PERSONAL_SUBSTITUTE_REACTION_EMOJI_RE.test(doneEmojiTrimmed);
  const nativeP2pEmojiInvalid = reactionEmojiFieldsVisible
    && (processingEmojiInvalid || doneEmojiInvalid);
  const candidate = personalSubstituteConfigForSave({
    ...draft,
    nativeP2pReactionEmoji: !reactionEmojiFieldsVisible && processingEmojiInvalid
      ? safeBaseProcessingEmoji
      : draft.nativeP2pReactionEmoji,
    nativeP2pDoneReactionEmoji: !reactionEmojiFieldsVisible && doneEmojiInvalid
      ? safeBaseDoneEmoji
      : draft.nativeP2pDoneReactionEmoji,
    targets: targetRows.flatMap(row => {
      const target = targetForRow(row);
      return target ? [target] : [];
    }),
  }, presenceValid ? parsedPresence : Number.NaN);
  const savedConfig = personalSubstituteConfigForSave(base);
  const requested = inboundPolicy(candidate);
  const withTargetPolicy = (
    config: PersonalSubstituteSaveConfig,
    value: PersonalSubstituteSettingsValue,
  ) => {
    const target = value.botOptions.find(bot => bot.larkAppId === config.targetBotAppId);
    return applyGuestToolPolicyToPersonalSubstitute(config, {
      larkAppId: config.targetBotAppId ?? '',
      guestToolPolicy: target?.guestToolPolicy?.source === 'configured'
        ? target.guestToolPolicy.mode
        : undefined,
    });
  };
  const dirty = JSON.stringify(candidate) !== JSON.stringify(savedConfig);
  // Auto-detected owner rows can make the form saveable before any user edit.
  const edited = dirty && (migrationPolicyEdited || draft.targetBotAppId !== base.targetBotAppId);
  const conflict = edited && props.value.revision !== base.revision;
  useEffect(() => {
    // A background read can arrive while editing, including after a rejected PUT.
    if (props.value === base) return;
    if (edited && JSON.stringify(candidate) !== JSON.stringify(personalSubstituteConfigForSave(props.value))) {
      // botOptions carries runtime availability (online/offline) rather than
      // saved config. Refresh it without discarding the in-progress draft so the
      // union-id retry effect still observes the Bot coming back online.
      if (JSON.stringify(draft.botOptions) !== JSON.stringify(props.value.botOptions)) {
        setDraft(current => ({ ...current, botOptions: props.value.botOptions }));
      }
      return;
    }
    setBase(props.value);
    setSenderEditorEpoch(epoch => epoch + 1);
    ownerRefreshEpoch.current += 1;
    setDraft(props.value);
    setTargetRows(rowsFromValue(props.value));
    setOwnerRefresh({ kind: 'idle' });
    setPresenceDraft(String(props.value.ownerPresencePauseMinutes));
    // Do not reset the platform probe here: a save/refresh supplies a fresh
    // value object with the same transport/target/owners, and the probe effect
    // below already re-runs when any of those inputs change. Clearing to a
    // keyless `idle` made the key-matched view synthesize a perpetual
    // `checking` with no re-probe, blocking save after a successful save.
    setMigrationPolicyEdited(false);
  }, [props.value, edited]);
  // Target selection and its automatic app-scoped identity cleanup are not a
  // policy edit. Only an explicit form edit supplies a full migration candidate.
  const migrationConfigDirty = JSON.stringify({ ...candidate, targetBotAppId: null })
    !== JSON.stringify({ ...savedConfig, targetBotAppId: null });
  const openIdsValid = (['trustedSenderOpenIds', 'ignoredSenderOpenIds'] as const).every(field =>
    normalizedList(draft[field]).every(value => value.startsWith('ou_')));
  let commandError: string | null = null;
  try {
    for (const prefixes of [draft.triggerPrefixes, draft.groupTriggerPrefixes, draft.dmTriggerPrefixes]) {
      validatePersonalSubstitutePrefixText(prefixes.join('\n'));
    }
    validatePersonalSubstituteCommandConflicts({
      enabled: candidate.enabled,
      triggerPrefixes: candidate.triggerPrefixes,
      groupTriggerPrefixes: candidate.groupTriggerPrefixes,
      dmTriggerPrefixes: candidate.dmTriggerPrefixes,
      groupRequirePrefix: candidate.groupRequirePrefix,
      dmRequirePrefix: candidate.dmRequirePrefix,
      pauseCommand: candidate.pauseCommand || undefined,
      resumeCommand: candidate.resumeCommand || undefined,
    });
  } catch (error) {
    commandError = error instanceof Error ? error.message : String(error);
  }
  const selectedBot = draft.botOptions.find(bot => bot.larkAppId === draft.targetBotAppId);
  const hasMatchableTarget = (candidate.targets ?? [])
    .some(target => !!(target.openId || target.userId || target.unionId));
  const hasUnresolvedEmail = targetRows.some(row =>
    row.idField === 'email' && !!row.idValue.trim() && !targetForRow(row)?.openId);
  const targetsResolving = targetRows.some(row => row.resolving === true);
  const ownerIdentityUncertain = ownerRefresh.kind === 'refreshing'
    || targetRows.some(row => row.autoOwnerInvalid === true);
  const platformKey = `${draft.targetBotAppId ?? ''}\0${platformOwnerUnionKey}`;
  const currentPlatform: PlatformStatus = draft.transport === 'platform' && draft.targetBotAppId
    ? platform.key === platformKey ? platform : { kind: 'checking', key: platformKey }
    : { kind: 'idle' };
  const platformError = !candidate.enabled || candidate.transport !== 'platform'
    ? null
    : currentPlatform.kind === 'idle' || currentPlatform.kind === 'checking'
      ? 'platformChecking'
      : !currentPlatform.probe || currentPlatform.probe.reason
        ? 'platformUnavailable'
        : !currentPlatform.probe.sendAsUserSupported
          ? 'platformUnsupported'
          : currentPlatform.ownerIdentityComplete !== true
            ? 'platformIdentity'
          : !currentPlatform.probe.userAuthorizedSendAsUser
            ? 'platformAuthorization'
            : null;
  const nativeP2pKey = `${draft.targetBotAppId ?? ''}\0${nativeP2pOwnerOpenId}\0${draft.transport}`;
  const nativeOAuthContextReady = nativeOAuthActive && !nativeOAuthContextDirty
    && !!draft.targetBotAppId && !!nativeP2pOwnerOpenId;
  const currentNativeOAuth: NativeP2pStatus = nativeOAuthContextReady
    ? nativeP2p.key === nativeP2pKey ? nativeP2p : { kind: 'checking', key: nativeP2pKey, requiredScopes: [], grantedScopes: [], missingScopes: [] }
    : { kind: 'idle', requiredScopes: [], grantedScopes: [], missingScopes: [] };
  const currentNativeP2p: NativeP2pStatus = nativeP2pActive
    ? currentNativeOAuth
    : { kind: 'idle', requiredScopes: [], grantedScopes: [], missingScopes: [] };
  const groupStatus = currentNativeOAuth.group;
  const currentNativeGroup: NativeP2pStatus = nativeGroupActive ? {
    kind: currentNativeOAuth.kind === 'ready' && !groupStatus ? 'unavailable' : currentNativeOAuth.kind,
    ...(currentNativeOAuth.key ? { key: currentNativeOAuth.key } : {}),
    ...(groupStatus?.state ? { state: groupStatus.state } : {}),
    requiredScopes: groupStatus?.requiredScopes ?? [],
    grantedScopes: groupStatus?.grantedScopes ?? [],
    missingScopes: groupStatus?.missingScopes ?? [],
  } : { kind: 'idle', requiredScopes: [], grantedScopes: [], missingScopes: [] };
  const nativeGroupVisible = nativeGroupActive && nativeOAuthContextReady;
  const hours = draft.activeHours ?? { enabled: false, start: '21:00', end: '10:00' };
  const ranges = [{ start: hours.start, end: hours.end }, ...(hours.additional ?? [])];
  const setRanges = ([first, ...additional]: typeof ranges) => {
    if (first) patch({ activeHours: { ...hours, ...first, additional: additional.length ? additional : undefined } });
  };
  const invalidHours = !validPersonalSubstituteHours(hours);
  const effectiveGuestPolicy: GuestToolPolicy = withTargetPolicy(candidate, draft).readOnlyTools !== false
    ? 'readonly'
    : 'off';
  const pluginError = unprefixedPluginError(candidate);
  const validation = !validProgressReminderSec(draft.progressReminderSec) ? 'reminder'
    : pluginError ? 'pluginError' : invalidHours ? 'hours' : !presenceValid
    ? 'presence'
    : !openIdsValid
      ? 'openIds'
      : ownerIdentityUncertain
        ? 'ownerRefresh'
        : candidate.enabled && !candidate.targetBotAppId
        ? 'target'
        : candidate.enabled && targetsResolving
          ? 'resolving'
          : candidate.enabled && hasUnresolvedEmail
            ? 'targetResolution'
            : candidate.enabled && !hasMatchableTarget
              ? 'targets'
              : candidate.enabled && effectiveGuestPolicy === 'readonly' && selectedBot?.readOnlySupported === false
                ? 'readOnly'
                : candidate.enabled && candidate.transport !== 'platform' && candidate.nativeP2pEnabled && !nativeP2pOwnerOpenId
                  ? 'nativeOwner'
                  : nativeP2pEmojiInvalid
                    ? 'nativeEmoji'
                    : commandError
                  ? 'commands'
                  : platformError;
  const migrationFeedback: React.ReactNode = migration?.kind === 'success' ? (
    <p className="hint-ok" role="status">{tr('settings.personalSubstituteMigrationSuccess')}</p>
  ) : migration?.kind === 'partial' ? (
    <p className="hint-warn-inline" role="alert" data-testid="personal-substitute-migration-partial">
      {tr('settings.personalSubstituteMigrationPartial', {
        count: migration.failedBotAppIds?.length ?? 0,
        ids: migration.failedBotAppIds?.join(', ') ?? '',
      })}
    </p>
  ) : migration?.kind === 'error' ? (
    <p className="hint-warn-inline" role="alert">
      {tr('settings.personalSubstituteMigrationFailed', { detail: migration.detail ?? '' })}
    </p>
  ) : null;
  const botOptions = useMemo(() => {
    const options = [...draft.botOptions];
    if (draft.targetBotAppId && !options.some(bot => bot.larkAppId === draft.targetBotAppId)) {
      options.push({
        larkAppId: draft.targetBotAppId,
        botName: null,
        cliId: '',
        online: false,
        legacyReplyAsOwner: false,
        readOnlySupported: false,
        ownerGroupFollow: { enabled: false },
      });
    }
    return options;
  }, [draft.botOptions, draft.targetBotAppId]);
  // The textarea keeps one raw string element; an empty/whitespace-only edit is
  // semantically "no prefix", so judge by the same token parser used on save.
  const hasGroupTriggerPrefixes = parsePersonalSubstitutePrefixText(draft.groupTriggerPrefixes.join('\n')).length > 0;
  const hasDmTriggerPrefixes = parsePersonalSubstitutePrefixText(draft.dmTriggerPrefixes.join('\n')).length > 0;
  const groupPrefixEffective = hasGroupTriggerPrefixes && draft.groupRequirePrefix;
  const dmPrefixEffective = hasDmTriggerPrefixes && draft.dmRequirePrefix;
  const pluginMentionRequired = independentInbound && !groupPrefixEffective;
  const advancedSummary = [
    tr(draft.replyMode === 'quote'
      ? 'settings.personalSubstituteReplyModeQuote'
      : 'settings.personalSubstituteReplyModeThread'),
    tr(draft.chatScope === 'allowlist'
      ? 'settings.personalSubstituteChatScopeAllowlist'
      : draft.chatScope === 'blocklist'
        ? 'settings.personalSubstituteChatScopeBlocklist'
        : 'settings.personalSubstituteChatScopeAllShort'),
    ...(draft.dmReplyMode ? [tr('settings.personalSubstituteDmReplyMode') + ' ' + tr(draft.dmReplyMode === 'plain'
      ? 'settings.personalSubstituteDmPlain' : draft.dmReplyMode === 'quote'
        ? 'settings.personalSubstituteReplyModeQuote' : 'settings.personalSubstituteReplyModeThread')] : []),
    tr(draft.requireMention && groupPrefixEffective
      ? 'settings.personalSubstituteAdvancedMentionPrefix'
      : draft.requireMention || pluginMentionRequired
        ? (hasGroupTriggerPrefixes
          ? 'settings.personalSubstituteAdvancedMention'
          : 'settings.personalSubstituteAdvancedMentionOnly')
        : groupPrefixEffective
          ? 'settings.personalSubstituteAdvancedPrefix'
          : 'settings.personalSubstituteAdvancedNoMentionPrefix'),
    tr(GUEST_POLICY_TEXT_KEYS[effectiveGuestPolicy]),
  ].join(' · ');

  const listField = (
    field: 'chats' | 'alwaysOnChats' | 'ownerBangChats' | 'excludedChats' | 'groupTriggerPrefixes' | 'dmTriggerPrefixes' | 'keywords',
    label: string,
    help: string,
    placeholder?: string,
  ) => (
    <label className="personal-substitute-field">
      <FieldTitle help={help}>{label}</FieldTitle>
      <textarea
        rows={3}
        data-testid={`personal-substitute-${field}`}
        data-input={`personalSubstitute.${field}`}
        aria-label={label}
        value={listText(draft[field])}
        placeholder={placeholder}
        disabled={controlsDisabled}
        onChange={event => {
          const nextValue = event.currentTarget.value;
          patch({ [field]: [nextValue] });
        }}
      />
    </label>
  );

  async function resolveTargetRow(key: number): Promise<void> {
    const row = targetRows.find(candidateRow => candidateRow.key === key);
    if (!row || controlsDisabled) return;
    const idValue = row.idValue.trim();
    if (!idValue) {
      setTargetRows(rows => rows.map(current => current.key === key
        ? { ...current, resolving: false, resolution: undefined }
        : current));
      return;
    }
    const targetBotAppId = selectedTargetRef.current;
    if (!targetBotAppId) {
      setTargetRows(rows => rows.map(current => current.key === key
        ? { ...current, resolving: false, resolution: { ok: false, reason: 'unresolvable' } }
        : current));
      return;
    }
    const signature = `${targetBotAppId}\0${row.idField}\0${idValue}`;
    if (resolutionInFlight.current.get(key) === signature) return;
    resolutionInFlight.current.set(key, signature);
    const epoch = (resolveEpochs.current.get(key) ?? 0) + 1;
    resolveEpochs.current.set(key, epoch);
    setTargetRows(rows => rows.map(current => current.key === key
      ? { ...current, resolving: true, resolution: undefined }
      : current));
    const input: SubstituteTarget = { [row.idField]: idValue };
    if (row.name.trim()) input.name = row.name.trim();
    const result = await resolveSubstituteTarget(targetBotAppId, input);
    if (resolutionInFlight.current.get(key) === signature) resolutionInFlight.current.delete(key);
    if (resolveEpochs.current.get(key) !== epoch || selectedTargetRef.current !== targetBotAppId) return;
    const currentRow = targetRowsRef.current.find(candidateRow => candidateRow.key === key);
    if (!currentRow || currentRow.idField !== row.idField || currentRow.idValue.trim() !== idValue) return;
    setTargetRows(rows => rows.map(current => {
      if (current.key !== key || current.idField !== row.idField || current.idValue.trim() !== idValue) return current;
      if (!result.ok) {
        return { ...current, resolving: false, resolution: { ok: false, reason: 'resolve_failed', detail: result.error } };
      }
      const entry = result.resolution;
      if (entry?.ok !== true) {
        return { ...current, resolving: false, resolution: { ok: false, reason: entry?.reason ?? 'unresolvable' } };
      }
      if (entry.appId) {
        const name = current.name !== row.name ? current.name : entry.name ?? current.name;
        return {
          ...current,
          name,
          persisted: { appId: entry.appId, ...(name.trim() ? { name: name.trim() } : {}) },
          originalIdField: 'appId',
          resolving: false,
          resolution: { ok: true, name, appId: entry.appId },
        };
      }
      if (entry.openId) {
        // A display-name edit is independent of person resolution. Preserve it
        // when the late response arrives instead of restoring the request name.
        const name = current.name !== row.name ? current.name : entry.name ?? current.name;
        const identityFieldEdited = current.persisted[current.idField]?.trim() !== idValue
          || (current.originalIdField !== undefined && current.originalIdField !== current.idField);
        const preservedUnionId = !identityFieldEdited && current.idField !== 'unionId'
          ? current.persisted.unionId
          : undefined;
        const persisted = mergeVerifiedPersonalSubstituteOwnerUnionId({
          openId: entry.openId,
          [current.idField]: idValue,
          ...(preservedUnionId ? { unionId: preservedUnionId } : {}),
        }, entry);
        if (name.trim()) persisted.name = name.trim();
        if (entry.avatarUrl) persisted.avatarUrl = entry.avatarUrl;
        return {
          ...current,
          name,
          persisted,
          originalIdField: current.idField,
          resolving: false,
          resolution: { ok: true, name, avatarUrl: entry.avatarUrl },
        };
      }
      if (current.idField === 'userId') {
        const persisted: SubstituteTarget = { userId: idValue };
        if (current.name.trim()) persisted.name = current.name.trim();
        return { ...current, persisted, originalIdField: 'userId', resolving: false, resolution: { ok: true, name: current.name } };
      }
      return { ...current, resolving: false, resolution: { ok: false, reason: 'unresolvable' } };
    }));
    if (result.ok && result.resolution?.ok === true) setMigrationPolicyEdited(true);
  }

  useEffect(() => {
    const targetBotAppId = draft.targetBotAppId;
    if (draft.transport !== 'platform' || !targetBotAppId) return;
    const online = selectedBot?.online === true;
    if (autoUnionResolutionTarget.current !== targetBotAppId) {
      autoUnionResolutionAttempts.current.clear();
      autoUnionResolutionTarget.current = targetBotAppId;
      autoUnionResolutionOnline.current = online;
    } else if (online && !autoUnionResolutionOnline.current) {
      autoUnionResolutionAttempts.current.clear();
    }
    autoUnionResolutionOnline.current = online;
    if (!online || controlsDisabled) return;
    const timer = globalThis.setTimeout(() => {
      for (const row of targetRowsRef.current) {
        const target = targetForRow(row);
        if (row.autoOwnerSource !== 'bot' || row.autoOwnerInvalid || row.resolving
            || !target?.openId || target.unionId) continue;
        // Initial props normalization may replace row keys. Identity the attempt by
        // person instead, and reset this set on retarget so A-B-A can retry.
        const attempt = `${targetBotAppId}\0${target.openId}`;
        if (autoUnionResolutionAttempts.current.has(attempt)) continue;
        autoUnionResolutionAttempts.current.add(attempt);
        void resolveTargetRow(row.key);
      }
    }, 0);
    return () => globalThis.clearTimeout(timer);
  }, [draft.transport, draft.targetBotAppId, selectedBot?.online, controlsDisabled, automaticOwnerResolutionKey]);

  async function refreshOwnerIdentity(): Promise<void> {
    const targetBotAppId = selectedTargetRef.current;
    if (!targetBotAppId || controlsDisabled || ownerRefresh.kind === 'refreshing') return;
    const epoch = ++ownerRefreshEpoch.current;
    setOwnerRefresh({ kind: 'refreshing' });
    const owner = defaultOwnerFor(draft, targetBotAppId);
    if (owner) invalidAutoOwners.current.add(autoOwnerKey(targetBotAppId, owner.target));
    for (const row of targetRowsRef.current) {
      if (!row.autoOwnerSource) continue;
      const target = targetForRow(row);
      if (target) invalidAutoOwners.current.add(autoOwnerKey(targetBotAppId, target));
    }
    setTargetRows(rows => invalidateAutoOwners(rows));
    try {
      const response = await fetch('/api/settings', { cache: 'no-store' });
      const body = await response.json().catch(() => null) as { settings?: unknown } | null;
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const settings = body?.settings && typeof body.settings === 'object' && !Array.isArray(body.settings)
        ? body.settings as Record<string, unknown>
        : {};
      const fresh = parsePersonalSubstituteSettings(settings.personalSubstitute);
      const owner = defaultOwnerFor(fresh, targetBotAppId);
      if (!owner) throw new Error(tr('settings.personalSubstituteOwnerUnavailable'));
      if (selectedTargetRef.current !== targetBotAppId || ownerRefreshEpoch.current !== epoch) return;
      for (const attempt of autoUnionResolutionAttempts.current) {
        if (attempt.startsWith(`${targetBotAppId}\0`)) autoUnionResolutionAttempts.current.delete(attempt);
      }
      for (const key of invalidAutoOwners.current) {
        if (key.startsWith(`${targetBotAppId}\0`)) invalidAutoOwners.current.delete(key);
      }
      setDraft(current => ({
        ...current,
        botOptions: fresh.botOptions,
        defaultOwnerTarget: fresh.defaultOwnerTarget,
      }));
      updateTargetRows(rows => [
        makeTargetRow(owner.target, owner.source),
        ...rows.filter(row => !row.autoOwnerSource),
      ]);
      setOwnerRefresh({ kind: 'idle' });
    } catch (error) {
      if (selectedTargetRef.current === targetBotAppId && ownerRefreshEpoch.current === epoch) {
        setOwnerRefresh({ kind: 'error', detail: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  function targetResolutionText(resolution: TargetRowResolution): string {
    if (resolution.ok) return tr(resolution.appId
      ? 'settings.personalSubstituteAppIdResolved'
      : 'settings.personalSubstituteTargetResolved');
    switch (resolution.reason) {
      case 'cross_app_open_id': return tr('settings.personalSubstituteResolveCrossApp');
      case 'not_visible': return tr('settings.personalSubstituteResolveNotVisible');
      case 'resolve_failed': return tr('settings.personalSubstituteResolveFailed');
      default: return tr('settings.personalSubstituteResolveUnresolvable');
    }
  }

  async function migrateLegacy(): Promise<void> {
    const targetBotAppId = draft.targetBotAppId;
    if (!targetBotAppId || conflict || controlsDisabled || validation !== null || !props.onMigrationComplete) return;
    ownerRefreshEpoch.current += 1;
    setOwnerRefresh({ kind: 'idle' });
    const migrationCandidate = { ...candidate, enabled: true };
    const expansion = loosensGuestAccess(withTargetPolicy(savedConfig, base), withTargetPolicy(migrationCandidate, draft))
      || widensPersonalSubstituteAudience(savedConfig, migrationCandidate);
    if (expansion && !window.confirm(tr('settings.personalSubstituteConfirmExpansion'))) return;
    setMigration({ kind: 'pending' });
    try {
      const response = await fetch('/api/settings/personal-substitute/migrate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          targetBotAppId,
          revision: base.revision,
          ...(migrationPolicyEdited && migrationConfigDirty ? { config: candidate } : {}),
          ...(expansion ? { confirmAccessExpansion: true } : {}),
          ...(migration?.kind === 'partial' ? { retryBotAppIds: migration.failedBotAppIds ?? [] } : {}),
        }),
      });
      const body = await response.json().catch(() => ({})) as {
        ok?: boolean;
        settings?: unknown;
        failedBotAppIds?: unknown;
        error?: unknown;
        detail?: unknown;
      };
      if (!response.ok || body.ok === false || !body.settings) {
        throw new Error(String(body.detail ?? body.error ?? `HTTP ${response.status}`));
      }
      const failedBotAppIds = Array.isArray(body.failedBotAppIds)
        ? body.failedBotAppIds.filter((value): value is string => typeof value === 'string')
        : [];
      props.onMigrationComplete(body.settings);
      setMigration(failedBotAppIds.length
        ? { kind: 'partial', failedBotAppIds }
        : { kind: 'success' });
    } catch (error) {
      setMigration({ kind: 'error', detail: error instanceof Error ? error.message : String(error) });
    }
  }

  function openAdvancedIdentities(): void {
    setAdvancedOpen(true);
    globalThis.setTimeout(() => {
      if (typeof document === 'undefined') return;
      const section = document.querySelector<HTMLElement>(
        '[data-testid="personal-substitute-advanced"][data-state="open"] .personal-substitute-targets',
      );
      section?.scrollIntoView({ block: 'start' });
      section?.querySelector<HTMLElement>('[data-input$=".id"]')?.focus({ preventScroll: true });
    }, 0);
  }

  function identifyOwnerUnionIds(): void {
    openAdvancedIdentities();
    for (const row of targetRowsRef.current) {
      const target = targetForRow(row);
      if (!target || target.unionId || row.resolving) continue;
      if (target.openId || row.idField === 'email') void resolveTargetRow(row.key);
    }
  }

  async function authorizeNativeP2p(): Promise<void> {
    const appId = draft.targetBotAppId;
    const openId = nativeP2pOwnerOpenId;
    if (!appId || !openId || controlsDisabled || nativeOAuthContextDirty) return;
    try {
      const response = await fetch('/api/settings/personal-substitute/private-bot-p2p-authorize', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ appId, openId }),
      });
      const body = await response.json().catch(() => null) as { authUrl?: unknown; expiresAt?: unknown } | null;
      if (!response.ok || typeof body?.authUrl !== 'string' || !body.authUrl) throw new Error('authorization_unavailable');
      setNativeAuthorization({
        authUrl: body.authUrl,
        ...(typeof body.expiresAt === 'number' ? { expiresAt: body.expiresAt } : {}),
      });
      setNativeAuthorizationPending(true);
      window.open(body.authUrl, '_blank', 'noopener,noreferrer');
      setNativeP2pRefreshToken(token => token + 1);
    } catch {
      setNativeP2p({ kind: 'unavailable', requiredScopes: [], grantedScopes: [], missingScopes: [] });
    }
  }

  const platformProblem = (() => {
    const probe = currentPlatform.probe;
    if (currentPlatform.kind === 'unavailable') {
      return tr('settings.personalSubstitutePlatformProbeFailed', { detail: 'request_failed' });
    }
    if (!probe?.reason) return null;
    if (probe.reason === 'unbound' || probe.reason === 'missing_machine_token') {
      return tr('settings.personalSubstitutePlatformUnbound');
    }
    if (probe.reason === 'not_deployed') return tr('settings.personalSubstitutePlatformNotDeployed');
    return tr('settings.personalSubstitutePlatformProbeFailed', { detail: probe.reason });
  })();
  const platformProbeFailed = currentPlatform.kind === 'unavailable' || !!currentPlatform.probe?.reason;
  const platformIdentityIncomplete = currentPlatform.ownerIdentityComplete === false;
  const platformAuthorizationPending = !!currentPlatform.probe && !platformProbeFailed
    && currentPlatform.probe.bound && currentPlatform.probe.sendAsUserSupported
    && !currentPlatform.probe.userAuthorizedSendAsUser;
  // A definite unbound/unsupported probe may offer a different configuration.
  // A failed probe is inconclusive and must not be presented as proof that the
  // platform lacks send_as_user. This link never changes the running policy.
  const platformDefinitelyUnbound = currentPlatform.probe?.reason === 'unbound'
    || currentPlatform.probe?.reason === 'missing_machine_token'
    || (!platformProbeFailed && currentPlatform.probe?.bound === false);
  const showGroupReplyFallback = !!currentPlatform.probe && (
    platformDefinitelyUnbound
    || (!platformProbeFailed && !currentPlatform.probe.sendAsUserSupported)
  );
  const groupReplyFallbackHref = botDefaultsHref({
    ...(draft.targetBotAppId ? { bot: draft.targetBotAppId } : {}),
    section: 'substitute',
  });
  const guestPolicySummary = (
    <div
      className={`personal-substitute-guest-policy is-${effectiveGuestPolicy}`}
      data-testid="personal-substitute-guest-policy"
      data-policy={effectiveGuestPolicy}
      data-policy-source={selectedBot?.guestToolPolicy?.source ?? 'legacy-substitute'}
      role="note"
    >
      <strong>{tr('settings.personalSubstituteGuestPolicyCurrent', {
        policy: tr(GUEST_POLICY_TEXT_KEYS[effectiveGuestPolicy]),
      })}</strong>
      <p>
        {effectiveGuestPolicy === 'off'
          ? tr('settings.personalSubstituteGuestPolicyOffWarning')
          : tr('settings.personalSubstituteGuestPolicyReadonlyHelp')}
      </p>
      {selectedBot?.guestToolPolicy && selectedBot.guestToolPolicy.source !== 'configured' ? (
        <p data-testid="personal-substitute-guest-policy-legacy">{tr('settings.personalSubstituteGuestPolicyLegacy')}</p>
      ) : null}
      {effectiveGuestPolicy === 'readonly' && selectedBot ? (
        <p data-testid="personal-substitute-policy-capability">
          {selectedBot.readOnlySupported ? tr('settings.personalSubstituteReadOnlySupported') : tr('settings.personalSubstituteReadOnlyUnsupported')}
        </p>
      ) : null}
      {draft.targetBotAppId ? (
        <a
          className="btn-link"
          data-testid="personal-substitute-guest-policy-open"
          href={botDefaultsHref({ bot: draft.targetBotAppId, tab: 'security', section: 'guest-tool-policy' })}
        >
          {tr('settings.personalSubstituteGuestPolicyOpen')}
        </a>
      ) : null}
    </div>
  );

  return (
    <div
      className="settings-personal-substitute"
      data-testid="personal-substitute-settings"
      aria-busy={props.saving || migration?.kind === 'pending'}
    >
      <p className="settings-help">{tr('settings.personalSubstituteIntro')}</p>

      <div className="personal-substitute-policy-grid" data-testid="personal-substitute-main-grid">
        <fieldset className="personal-substitute-group personal-substitute-group-target" data-group="target">
          <legend>{tr('settings.personalSubstituteTargetGroup')}</legend>
          <p className="settings-help">{tr('settings.personalSubstituteTargetGroupHelp')}</p>
          <ToggleRow
            title={tr('settings.personalSubstituteEnabled')}
            help={tr('settings.personalSubstituteEnabledHelp')}
            checked={draft.enabled}
            disabled={controlsDisabled}
            dataAction="toggle-personal-substitute"
            onChange={enabled => patch({ enabled })}
          />
          <div className="settings-field-row">
            <FieldTitle help={tr('settings.personalSubstituteTargetHelp')}>{tr('settings.personalSubstituteTarget')}</FieldTitle>
            <select
              data-testid="personal-substitute-target"
              data-action="select-personal-substitute-target"
              aria-label={tr('settings.personalSubstituteTarget')}
              value={draft.targetBotAppId ?? ''}
              disabled={controlsDisabled}
              onChange={event => {
                setMigration(null);
                ownerRefreshEpoch.current += 1;
                setOwnerRefresh({ kind: 'idle' });
                const targetBotAppId = event.currentTarget.value || null;
                const targets = targetRows.flatMap(row => {
                  const target = targetForRow(row);
                  return target ? [target] : [];
                });
                const next = retargetPersonalSubstituteSettings({ ...draft, targets }, targetBotAppId);
                setDraft(next);
                setTargetRows(rowsFromValue(next));
              }}
            >
              <option value="">{tr('settings.personalSubstituteTargetPlaceholder')}</option>
              {botOptions.map(bot => (
                <option key={bot.larkAppId} value={bot.larkAppId}>
                  {[bot.botName || bot.larkAppId, bot.cliId].filter(Boolean).join(' · ')}
                </option>
              ))}
            </select>
          </div>
          {selectedBot ? (
            <div className="personal-substitute-bot-meta" data-testid="personal-substitute-target-meta">
              <span className={selectedBot.online ? 'is-ready' : 'is-warning'}>
                {selectedBot.online ? tr('settings.personalSubstituteOnline') : tr('settings.personalSubstituteOffline')}
              </span>
              {selectedBot.legacyReplyAsOwner ? <span>{tr('settings.personalSubstituteLegacyShort')}</span> : null}
            </div>
          ) : null}
          {guestPolicySummary}
          <div className="personal-substitute-transport" data-testid="personal-substitute-transport" role="radiogroup" aria-label={tr('settings.personalSubstituteTransportGroup')}>
            <FieldTitle help={tr('settings.personalSubstituteTransportGroupHelp')}>{tr('settings.personalSubstituteTransportGroup')}</FieldTitle>
            <div className="personal-substitute-transport-options">
              <label className={`personal-substitute-transport-option ${draft.transport === 'platform' ? 'is-selected' : ''}`}>
                <input
                  type="radio"
                  name="personal-substitute-transport"
                  value="platform"
                  checked={draft.transport === 'platform'}
                  disabled={controlsDisabled}
                  data-testid="personal-substitute-transport-platform"
                  onChange={() => patch({ transport: 'platform' })}
                />
                <span>
                  <strong>{tr('settings.personalSubstituteTransportPlatform')}</strong>
                  <small>{tr('settings.personalSubstituteTransportPlatformShort')}</small>
                </span>
              </label>
              <label className={`personal-substitute-transport-option ${draft.transport === 'plugin' ? 'is-selected' : ''}`}>
                <input
                  type="radio"
                  name="personal-substitute-transport"
                  value="plugin"
                  checked={draft.transport === 'plugin'}
                  disabled={controlsDisabled}
                  data-testid="personal-substitute-transport-plugin"
                  onChange={() => patch({ transport: 'plugin' })}
                />
                <span>
                  <strong>{tr('settings.personalSubstituteTransportPlugin')}</strong>
                  <small>{tr('settings.personalSubstituteTransportPluginShort')}</small>
                </span>
              </label>
            </div>
          </div>
          <label className="personal-substitute-field">
            <FieldTitle>{tr('settings.personalSubstituteInbound')}</FieldTitle>
            <select data-testid="personal-substitute-inbound" aria-label={tr('settings.personalSubstituteInbound')}
              disabled={controlsDisabled} value={draft.inboundTransport ?? ''}
              onChange={event => {
                const value = event.currentTarget.value;
                patch({ inboundTransport: isPersonalSubstituteInboundTransport(value) ? value : undefined });
              }}>
              <option value="">{tr('settings.personalSubstituteInboundFollow')}</option>
              <option value="plugin">{tr('settings.personalSubstituteInboundPlugin')}</option>
              <option value="auto">{tr('settings.personalSubstituteInboundAuto')}</option>
              <option value="platform" disabled>{tr('settings.personalSubstituteInboundPlatform')}</option>
            </select>
            <span className="settings-help" data-testid="personal-substitute-read-status">
              {tr('settings.personalSubstituteInboundPending')}
            </span>
          </label>
          {draft.targetBotAppId && draft.transport === 'platform' && (
              <div
                className="personal-substitute-platform-status"
                data-testid="personal-substitute-platform"
                data-platform-state={currentPlatform.probe && !currentPlatform.probe.reason
                  && currentPlatform.probe.sendAsUserSupported && currentPlatform.ownerIdentityComplete === true
                  && currentPlatform.probe.userAuthorizedSendAsUser
                  ? 'ready'
                  : currentPlatform.kind === 'ready' ? 'degraded' : currentPlatform.kind}
                data-platform-bound={currentPlatform.probe?.bound === true}
                data-platform-deployed={currentPlatform.probe?.endpointDeployed === true}
                data-send-as-user={currentPlatform.probe?.sendAsUserSupported === true}
                data-user-authorized={currentPlatform.probe?.userAuthorizedSendAsUser === true}
                data-owner-identity-complete={currentPlatform.ownerIdentityComplete === true}
                role="status"
              >
                <strong>{tr('settings.personalSubstituteTransportPlatform')}</strong>
                {!draft.inboundTransport && <p className="settings-help">{tr('settings.personalSubstitutePlatformCoverage')}</p>}
                <p className="hint-warn-inline" data-testid="personal-substitute-platform-long-text-warning">
                  {tr('settings.personalSubstitutePlatformLongTextWarning')}
                </p>
                {currentPlatform.kind === 'checking' || currentPlatform.kind === 'idle' ? (
                  <p>{tr('settings.personalSubstitutePlatformChecking')}</p>
                ) : (
                  <div className="personal-substitute-platform-probe">
                    {platformProblem ? (
                      <div data-probe="failure" className="is-unavailable">
                        <div className="personal-substitute-platform-probe-header">
                          <span>{tr('settings.personalSubstitutePlatformProbe')}</span>
                          <strong className="personal-substitute-platform-badge">{tr('settings.personalSubstitutePlatformProbeFailedShort')}</strong>
                        </div>
                        <p className="personal-substitute-platform-detail" data-testid="personal-substitute-platform-error">{platformProblem}</p>
                        <div className="personal-substitute-platform-actions">
                          <button type="button" className="secondary" data-testid="personal-substitute-platform-retry" disabled={controlsDisabled} onClick={() => setPlatformRefreshToken(token => token + 1)}>
                            {tr('settings.personalSubstitutePlatformRetry')}
                          </button>
                        </div>
                      </div>
                    ) : null}
                    {currentPlatform.probe ? (
                      <>
                        <div data-probe="binding" className={currentPlatform.probe.bound ? 'is-ready' : 'is-unavailable'}>
                          <div className="personal-substitute-platform-probe-header">
                            <span>{tr('settings.personalSubstitutePlatformBinding')}</span>
                            <strong className="personal-substitute-platform-badge">{currentPlatform.probe.bound ? tr('settings.personalSubstitutePlatformBound') : tr('settings.personalSubstitutePlatformNotBound')}</strong>
                          </div>
                          {!currentPlatform.probe.bound && !currentPlatform.probe.reason ? (
                            <p className="personal-substitute-platform-detail">{tr('settings.personalSubstitutePlatformUnbound')}</p>
                          ) : null}
                        </div>
                        <div data-probe="send" className={!platformProbeFailed && currentPlatform.probe.sendAsUserSupported ? 'is-ready' : 'is-unavailable'}>
                          <div className="personal-substitute-platform-probe-header">
                            <code>im:message.send_as_user</code>
                            <strong className="personal-substitute-platform-badge">{platformProbeFailed
                              ? tr('settings.personalSubstitutePlatformProbeFailedShort')
                              : currentPlatform.probe.sendAsUserSupported
                                ? tr('settings.personalSubstitutePlatformSendSupported')
                                : tr('settings.personalSubstitutePlatformSendNotEnabled')}</strong>
                          </div>
                          {!platformProbeFailed && !currentPlatform.probe.sendAsUserSupported ? (
                            <p className="personal-substitute-platform-detail">{tr('settings.personalSubstitutePlatformSendUnsupported')}</p>
                          ) : null}
                        </div>
                        {!platformProbeFailed ? (
                          <div data-probe="owner-identity" className={platformIdentityIncomplete ? 'is-unavailable' : 'is-ready'}>
                            <div className="personal-substitute-platform-probe-header">
                              <span>{tr('settings.personalSubstitutePlatformOwnerIdentity')}</span>
                              <strong className="personal-substitute-platform-badge">{platformIdentityIncomplete
                                ? tr('settings.personalSubstitutePlatformOwnerIdentityPending')
                                : tr('settings.personalSubstitutePlatformOwnerIdentityComplete')}</strong>
                            </div>
                            {platformIdentityIncomplete ? (
                              <>
                                <p className="personal-substitute-platform-detail">{tr('settings.personalSubstitutePlatformOwnerIdentityRequired')}</p>
                                <div className="personal-substitute-platform-actions">
                                  <button type="button" className="secondary" data-testid="personal-substitute-owner-identify" disabled={controlsDisabled || targetRows.some(row => row.resolving)} onClick={identifyOwnerUnionIds}>
                                    {targetRows.some(row => row.resolving)
                                      ? tr('settings.personalSubstituteOwnerIdentifying')
                                      : tr('settings.personalSubstituteOwnerIdentify')}
                                  </button>
                                  <button type="button" className="secondary" data-testid="personal-substitute-owner-advanced" disabled={controlsDisabled} onClick={openAdvancedIdentities}>
                                    {tr('settings.personalSubstituteOwnerAdvanced')}
                                  </button>
                                </div>
                              </>
                            ) : null}
                          </div>
                        ) : null}
                        {!platformProbeFailed && currentPlatform.probe.bound && currentPlatform.probe.sendAsUserSupported ? (
                          <div data-probe="authorization" className={currentPlatform.probe.userAuthorizedSendAsUser ? 'is-ready' : 'is-unavailable'}>
                            <div className="personal-substitute-platform-probe-header">
                              <span>{tr('settings.personalSubstitutePlatformOwnerAuthorization')}</span>
                              <strong className="personal-substitute-platform-badge">{currentPlatform.probe.userAuthorizedSendAsUser
                                ? tr('settings.personalSubstitutePlatformOwnerAuthorized')
                                : platformIdentityIncomplete
                                  ? tr('settings.personalSubstitutePlatformOwnerIdentityPending')
                                  : tr('settings.personalSubstitutePlatformOwnerUnauthorized')}</strong>
                            </div>
                            {platformAuthorizationPending ? (
                              <p className="personal-substitute-platform-detail">{tr(platformIdentityIncomplete
                                ? 'settings.personalSubstitutePlatformAuthorizationAfterIdentity'
                                : 'settings.personalSubstitutePlatformOwnerAuthorizationRequired')}</p>
                            ) : null}
                            {platformAuthorizationPending ? (
                              <div className="personal-substitute-platform-actions">
                                {currentPlatform.probe.platformCredentialsUrl ? (
                                  <a
                                    className="btn-link primary personal-substitute-platform-authorize"
                                    data-testid="personal-substitute-platform-authorize"
                                    href={currentPlatform.probe.platformCredentialsUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    onClick={() => setAuthorizationReturnPending(true)}
                                  >{tr('settings.personalSubstitutePlatformAuthorize')}</a>
                                ) : null}
                                <button type="button" className="secondary" data-testid="personal-substitute-platform-recheck" disabled={controlsDisabled} onClick={() => setPlatformRefreshToken(token => token + 1)}>
                                  {tr('settings.personalSubstitutePlatformRecheckAuthorization')}
                                </button>
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                        {currentPlatform.probe.larkUserScopesError ? <code className="personal-substitute-platform-scope-error">{currentPlatform.probe.larkUserScopesError}</code> : null}
                      </>
                    ) : null}
                    {showGroupReplyFallback ? (
                      <div className="personal-substitute-platform-fallback" data-testid="personal-substitute-group-reply-fallback" role="note">
                        <strong>{tr('settings.personalSubstituteGroupReplyFallbackTitle')}</strong>
                        <p className="personal-substitute-platform-detail">{tr('settings.personalSubstituteGroupReplyFallbackHelp')}</p>
                        <div className="personal-substitute-platform-actions">
                          <a className="btn-link primary" data-testid="personal-substitute-group-reply-fallback-open" href={groupReplyFallbackHref}>
                            {tr('settings.personalSubstituteGroupReplyFallbackOpen')}
                          </a>
                        </div>
                      </div>
                    ) : null}
                  </div>
                )}
              </div>
          )}
          {draft.targetBotAppId && (draft.transport === 'plugin' || pluginInbound) && (
              <div
                className={`personal-substitute-bridge-status is-${bridge.kind}`}
                data-testid="personal-substitute-bridge"
                data-bridge-state={bridge.kind}
                data-bridge-count={bridge.count}
                data-bridge-inbound-count={bridge.inboundCount}
                role="status"
              >
                {pluginInbound && <p className="settings-help">{tr('settings.personalSubstitutePluginCoverage')}</p>}
                {bridge.kind === 'checking' ? (
                  <p>{tr('settings.personalSubstituteBridgeChecking')}</p>
                ) : (
                  <div className="personal-substitute-bridge-channels">
                    {!independentInbound && <div className={`personal-substitute-bridge-channel ${bridge.count > 0 ? 'is-ready' : 'is-unavailable'}`} data-channel="send">
                      <strong>{tr('settings.personalSubstituteBridgeSendLabel')}</strong>
                      <span>
                        {bridge.count > 0
                          ? tr('settings.personalSubstituteBridgeSendReady', { count: bridge.count })
                          : tr('settings.personalSubstituteBridgeSendUnavailable')}
                      </span>
                    </div>}
                    {pluginInbound && <div className={`personal-substitute-bridge-channel ${bridge.inboundCount === 1 ? 'is-ready' : 'is-unavailable'}`} data-channel="inbound">
                      <strong>{tr('settings.personalSubstituteBridgeInboundLabel')}</strong>
                      <span>
                        {bridge.inboundCount === 1
                          ? tr('settings.personalSubstituteBridgeInboundReady', { count: bridge.inboundCount })
                          : tr('settings.personalSubstituteBridgeInboundUnavailable')}
                      </span>
                    </div>}
                    {bridge.kind === 'degraded' && bridge.inboundCount === 0 ? (
                      <p className="personal-substitute-bridge-inbound-warning" data-testid="personal-substitute-bridge-inbound-warning">
                        {tr('settings.personalSubstituteBridgeInboundDegraded')}
                      </p>
                    ) : null}
                  </div>
                )}
                {bridge.bridges.length ? (
                  <ul className="personal-substitute-plugin-list">
                    {bridge.bridges.map(item => (
                      <li key={item.pluginId} data-testid="personal-substitute-plugin-entry">
                        <strong>{item.displayName || item.pluginId}</strong>
                        <span>
                          {[
                            item.ready ? tr('settings.personalSubstitutePluginOnline') : tr('settings.personalSubstitutePluginOffline'),
                            item.authenticated ? tr('settings.personalSubstitutePluginAuthenticated') : tr('settings.personalSubstitutePluginUnauthenticated'),
                            `${tr('settings.personalSubstituteBridgeSendLabel')}: ${item.capabilities.includes('send') ? '✓' : '—'}`,
                            `${tr('settings.personalSubstituteBridgeInboundLabel')}: ${item.capabilities.includes('inbound') ? '✓' : '—'}`,
                          ].join(' · ')}
                        </span>
                        {item.policy && <small data-testid="personal-substitute-policy">
                          {policySummary(item.policy)}
                        </small>}
                        {policyWarning(item) && <small role="alert" className="hint-warn-inline" data-testid="personal-substitute-policy-warning">
                          {tr('settings.personalSubstitutePluginPolicyWarning')}
                        </small>}
                        {item.reason || item.detail ? <small>{item.detail || item.reason}</small> : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {pluginInbound && bridge.kind !== 'checking' && bridge.inboundCount === 0 ? (
                  <p className="settings-help">
                    {tr('settings.personalSubstitutePluginInstallHelp')} <a href="#/plugins">{tr('settings.personalSubstitutePluginOpen')}</a>
                  </p>
                ) : null}
              </div>
          )}
          {!draft.targetBotAppId && (
            <div className="personal-substitute-target-idle">
              <p className="settings-help">{tr('settings.personalSubstituteTargetIdleHelp')}</p>
              <a className="btn-link" data-testid="personal-substitute-group-reply-fallback-open" href={groupReplyFallbackHref}>
                {tr('settings.personalSubstituteGroupReplyFallbackOpen')}
              </a>
            </div>
          )}

          {draft.legacyOwnerBotAppIds.length ? (
            <div className="personal-substitute-migration" data-testid="personal-substitute-legacy-warning">
              <strong>{tr('settings.personalSubstituteLegacyTitle')}</strong>
              <p>{tr('settings.personalSubstituteLegacyHelp', { count: draft.legacyOwnerBotAppIds.length })}</p>
              <ul>
                {draft.legacyOwnerBotAppIds.map(appId => {
                  const bot = draft.botOptions.find(option => option.larkAppId === appId);
                  return <li key={appId}><code>{bot?.botName ? `${bot.botName} (${appId})` : appId}</code></li>;
                })}
              </ul>
              <button
                type="button"
                className="secondary"
                data-action="migrate-personal-substitute"
                data-testid="personal-substitute-migrate"
                disabled={controlsDisabled || conflict || !draft.targetBotAppId || validation !== null || !props.onMigrationComplete}
                onClick={() => void migrateLegacy()}
              >
                {migration?.kind === 'pending'
                  ? tr('settings.personalSubstituteMigrating')
                  : tr('settings.personalSubstituteMigrate')}
              </button>
              {migrationFeedback}
            </div>
          ) : null}
          {!draft.legacyOwnerBotAppIds.length && migrationFeedback ? (
            <div className="personal-substitute-migration" data-testid="personal-substitute-migration-result">
              {migrationFeedback}
              {migration?.kind === 'partial' ? (
                <button
                  type="button"
                  className="secondary"
                  data-action="migrate-personal-substitute"
                  data-testid="personal-substitute-migrate"
                  disabled={controlsDisabled || conflict || !draft.targetBotAppId || validation !== null || !props.onMigrationComplete}
                  onClick={() => void migrateLegacy()}
                >
                  {tr('settings.personalSubstituteMigrate')}
                </button>
              ) : null}
            </div>
          ) : null}
        </fieldset>

        <fieldset className="personal-substitute-group personal-substitute-group-chat" data-group="group">
          <legend>{tr('settings.personalSubstituteGroupRules')}</legend>
          <p className="settings-help">{tr('settings.personalSubstituteGroupRulesHelp')}</p>
          <ToggleRow title={tr('settings.personalSubstituteEnableGroup')} checked={draft.enableGroup} disabled={controlsDisabled} dataAction="personal-substitute-enable-group" onChange={enableGroup => patch({ enableGroup })} />
          <ToggleRow title={tr('settings.personalSubstituteRequireMention')} checked={draft.requireMention || pluginMentionRequired} disabled={controlsDisabled || pluginMentionRequired} dataAction="personal-substitute-require-mention" onChange={requireMention => patch({ requireMention })} />
          {draft.transport === 'platform' && draft.inboundTransport === undefined
            && listField('ownerBangChats', tr('settings.ownerBangChats'), tr('settings.ownerBangChatsHelp'), 'all-internal')}
          {listField('groupTriggerPrefixes', tr('settings.personalSubstituteGroupPrefixes'), tr('settings.personalSubstituteGroupPrefixesHelp'), '/ai\n!ai')}
          <ToggleRow
            title={tr('settings.personalSubstituteGroupPrefix')}
            checked={groupPrefixEffective}
            disabled={controlsDisabled || !hasGroupTriggerPrefixes}
            description={hasGroupTriggerPrefixes ? undefined : tr('settings.personalSubstitutePrefixToggleEmptyHelp')}
            dataAction="personal-substitute-group-prefix"
            onChange={groupRequirePrefix => patch({ groupRequirePrefix })}
          />
          {nativeGroupVisible ? (
            <div
              className={`personal-substitute-native-p2p-status is-${currentNativeGroup.kind}`}
              data-testid="personal-substitute-native-group-status"
              data-native-group-state={currentNativeGroup.kind === 'ready' ? currentNativeGroup.state ?? 'unknown' : currentNativeGroup.kind}
              role="status"
            >
              <strong>{tr('settings.personalSubstituteNativeGroupScopes')}</strong>
              <p className="settings-help">{tr('settings.personalSubstituteNativeGroupScopesHelp')}</p>
              {currentNativeGroup.kind === 'ready' ? (
                <p className={currentNativeGroup.state === 'ready' ? 'hint-ok' : 'hint-warn-inline'}>
                  {tr(currentNativeGroup.state === 'ready'
                    ? 'settings.personalSubstituteNativeGroupReady'
                    : 'settings.personalSubstituteNativeGroupMissing')}
                </p>
              ) : null}
              {currentNativeGroup.kind === 'checking' ? <p>{tr('settings.personalSubstituteNativeP2pChecking')}</p> : null}
              {currentNativeGroup.kind === 'unavailable' ? <p className="hint-warn-inline">{tr('settings.personalSubstituteNativeP2pUnavailable')}</p> : null}
              {currentNativeGroup.requiredScopes.length ? (
                <ul className="personal-substitute-native-p2p-scope-list">
                  {currentNativeGroup.requiredScopes.map(scope => {
                    const granted = currentNativeGroup.grantedScopes.includes(scope);
                    return <li key={scope} className={granted ? 'is-ready' : 'is-unavailable'} data-scope={scope}>
                      <code>{scope}</code>
                      <span>{tr(granted ? 'settings.personalSubstituteNativeP2pScopeReady' : 'settings.personalSubstituteNativeP2pScopeMissing')}</span>
                    </li>;
                  })}
                </ul>
              ) : null}
              <div className="personal-substitute-platform-actions">
                <button
                  type="button"
                  className="secondary"
                  data-testid="personal-substitute-native-group-authorize"
                  disabled={controlsDisabled}
                  onClick={() => void authorizeNativeP2p()}
                >{tr('settings.personalSubstituteNativeP2pAuthorize')}</button>
                <button
                  type="button"
                  className="secondary"
                  data-testid="personal-substitute-native-group-recheck"
                  disabled={controlsDisabled}
                  onClick={() => setNativeP2pRefreshToken(token => token + 1)}
                >{tr('settings.personalSubstituteNativeP2pRecheck')}</button>
              </div>
              {nativeAuthorization ? (
                <a className="btn-link" data-testid="personal-substitute-native-group-authorization-link" href={nativeAuthorization.authUrl} target="_blank" rel="noopener noreferrer">
                  {tr('settings.personalSubstituteNativeP2pAuthorizationOpen')}
                </a>
              ) : null}
              {nativeAuthorizationPending && currentNativeGroup.state !== 'ready' ? (
                <p className="settings-help">{tr('settings.personalSubstituteNativeP2pAuthorizationPending')}</p>
              ) : null}
            </div>
          ) : null}
        </fieldset>

        <fieldset className="personal-substitute-group personal-substitute-group-dm" data-group="dm">
          <legend>{tr('settings.personalSubstituteDmRules')}</legend>
          <p className="settings-help">{tr('settings.personalSubstituteDmRulesHelp')}</p>
          <ToggleRow
            title={tr('settings.personalSubstituteEnableDm')}
            checked={draft.enableDm}
            disabled={controlsDisabled}
            dataAction="personal-substitute-enable-dm"
            onChange={enableDm => patch(enableDm
              ? { enableDm: true }
              : { enableDm: false, nativeP2pEnabled: false })}
          />
          {!dmInboundAvailable && draft.enableDm ? (
            <p className="hint-warn-inline" data-testid="personal-substitute-dm-inbound-warning">
              {tr('settings.personalSubstituteDmInboundRequired')}
            </p>
          ) : null}
          {draft.transport === 'plugin' ? (
            <ToggleRow
              title={tr('settings.personalSubstituteNativeP2p')}
              help={tr('settings.personalSubstituteNativeP2pHelp')}
              checked={draft.nativeP2pEnabled}
              disabled={controlsDisabled}
              dataAction="personal-substitute-native-p2p"
              onChange={nativeP2pEnabled => patch({ nativeP2pEnabled, ...(nativeP2pEnabled ? { enableDm: true } : {}) })}
            />
          ) : null}
          {listField('dmTriggerPrefixes', tr('settings.personalSubstituteDmPrefixes'), tr('settings.personalSubstituteDmPrefixesHelp'), '/ai\n!ai')}
          <ToggleRow
            title={tr('settings.personalSubstituteDmPrefix')}
            checked={dmPrefixEffective}
            disabled={controlsDisabled || !hasDmTriggerPrefixes}
            description={hasDmTriggerPrefixes ? undefined : tr('settings.personalSubstitutePrefixToggleEmptyHelp')}
            dataAction="personal-substitute-dm-prefix"
            onChange={dmRequirePrefix => patch({ dmRequirePrefix })}
          />
          {independentInbound && draft.enableDm && !dmPrefixEffective && (
            <p className="settings-help" data-testid="personal-substitute-bare-self-help">
              {tr('settings.personalSubstituteBareSelfHelp')}
              {!hasFixedSelfChatSignature(candidate) && tr('settings.personalSubstituteBareSelfDisabled')}
            </p>
          )}
          {nativeP2pActive ? (
            <div className="personal-substitute-native-p2p-panel" data-testid="personal-substitute-native-p2p-panel">
              <p className="settings-help">{tr('settings.personalSubstituteNativeP2pNoCards')}</p>
              <div
                className={`personal-substitute-native-p2p-status is-${currentNativeP2p.kind}`}
                data-testid="personal-substitute-native-p2p-status"
                data-native-p2p-state={currentNativeP2p.kind === 'ready' ? currentNativeP2p.state ?? 'unknown' : currentNativeP2p.kind}
                role="status"
              >
                <strong>{tr('settings.personalSubstituteNativeP2pScopes')}</strong>
                <p className="settings-help">{tr(draft.transport === 'platform'
                  ? 'settings.personalSubstituteNativeP2pPlatformScopesHelp'
                  : 'settings.personalSubstituteNativeP2pScopesHelp')}</p>
                {nativeOAuthContextDirty ? (
                  <p className="hint-warn-inline" data-testid="personal-substitute-native-p2p-save-required">
                    {tr('settings.personalSubstituteNativeP2pSaveRequired')}
                  </p>
                ) : null}
                {draft.transport === 'platform' && currentPlatform.probe?.userAuthorizedSendAsUser === false ? (
                  <p className="hint-warn-inline" data-testid="personal-substitute-native-p2p-platform-unauthorized">
                    {tr('settings.personalSubstituteNativeP2pPlatformUnauthorized')}
                  </p>
                ) : null}
                {currentNativeP2p.kind === 'checking' ? <p>{tr('settings.personalSubstituteNativeP2pChecking')}</p> : null}
                {currentNativeP2p.kind === 'unavailable' ? <p className="hint-warn-inline">{tr('settings.personalSubstituteNativeP2pUnavailable')}</p> : null}
                {currentNativeP2p.kind === 'idle' && !nativeOAuthContextDirty ? <p>{tr('settings.personalSubstituteNativeP2pOwnerRequired')}</p> : null}
                {currentNativeP2p.requiredScopes.length ? (
                  <ul className="personal-substitute-native-p2p-scope-list">
                    {currentNativeP2p.requiredScopes.map(scope => {
                      const granted = currentNativeP2p.grantedScopes.includes(scope);
                      return <li key={scope} className={granted ? 'is-ready' : 'is-unavailable'} data-scope={scope}>
                        <code>{scope}</code>
                        <span>{tr(granted ? 'settings.personalSubstituteNativeP2pScopeReady' : 'settings.personalSubstituteNativeP2pScopeMissing')}</span>
                      </li>;
                    })}
                  </ul>
                ) : null}
                <div className="personal-substitute-platform-actions">
                  <button
                    type="button"
                    className="secondary"
                    data-testid="personal-substitute-native-p2p-authorize"
                    disabled={controlsDisabled || nativeOAuthContextDirty || !draft.targetBotAppId || !nativeP2pOwnerOpenId}
                    onClick={() => void authorizeNativeP2p()}
                  >{tr('settings.personalSubstituteNativeP2pAuthorize')}</button>
                  <button
                    type="button"
                    className="secondary"
                    data-testid="personal-substitute-native-p2p-recheck"
                    disabled={controlsDisabled || nativeOAuthContextDirty || !nativeP2pOwnerOpenId}
                    onClick={() => setNativeP2pRefreshToken(token => token + 1)}
                  >{tr('settings.personalSubstituteNativeP2pRecheck')}</button>
                </div>
                {nativeAuthorization ? (
                  <a className="btn-link" data-testid="personal-substitute-native-p2p-authorization-link" href={nativeAuthorization.authUrl} target="_blank" rel="noopener noreferrer">
                    {tr('settings.personalSubstituteNativeP2pAuthorizationOpen')}
                  </a>
                ) : null}
                {nativeAuthorizationPending && currentNativeP2p.state !== 'ready' ? (
                  <p className="settings-help">{tr('settings.personalSubstituteNativeP2pAuthorizationPending')}</p>
                ) : null}
              </div>
            </div>
          ) : null}
        </fieldset>

        <fieldset className="personal-substitute-group personal-substitute-group-core" data-group="core">
          <legend>{tr('settings.personalSubstituteCoreGroup')}</legend>
          <p className="settings-help">{tr('settings.personalSubstituteCoreGroupHelp')}</p>
          <div className="personal-substitute-toggle-grid">
            <ToggleRow title={tr('settings.personalSubstituteAllowExternal')} help={tr('settings.personalSubstituteAllowExternalHelp')} checked={draft.allowExternal} disabled={controlsDisabled} dataAction="personal-substitute-allow-external" onChange={allowExternal => patch({ allowExternal })} />
          </div>
          <ToggleRow title={tr('settings.personalHours')} checked={hours.enabled} disabled={controlsDisabled}
            dataAction="personal-substitute-hours" onChange={enabled => patch({ activeHours: { ...hours, enabled } })} />
          {(hours.enabled || invalidHours) && <>
            <ToggleRow title={tr('settings.personalWeekendAllDay')} checked={hours.weekendAllDay === true}
              disabled={controlsDisabled} dataAction="personal-substitute-weekend-all-day"
              onChange={weekendAllDay => patch({ activeHours: { ...hours, weekendAllDay } })} />
            {ranges.map((range, index) => (
              <div className="personal-substitute-policy-grid" key={index}>
                {(['start', 'end'] as const).map(key => (
                  <label key={key} className="personal-substitute-field">
                    {key === 'start' ? tr('settings.personalHoursStart')
                      : range.end && range.end < range.start ? tr('settings.personalHoursTomorrow') : tr('settings.personalHoursEnd')}
                    <input type="time" data-testid={'personal-hours-' + key + (index ? '-' + index : '')}
                      disabled={controlsDisabled} value={range[key]}
                      onChange={event => setRanges(ranges.map((item, i) =>
                        i === index ? { ...item, [key]: event.currentTarget.value } : item))} />
                  </label>
                ))}
                {ranges.length > 1 && <button type="button" className="secondary" disabled={controlsDisabled}
                  data-testid={'personal-hours-remove-' + index} onClick={() => setRanges(ranges.filter((_, i) => i !== index))}>
                  {tr('settings.personalHoursRemove')}
                </button>}
              </div>
            ))}
            <button type="button" className="secondary" disabled={controlsDisabled} data-testid="personal-hours-add"
              onClick={() => setRanges([...ranges, { start: '', end: '' }])}>{tr('settings.personalHoursAdd')}</button>
            <p className="settings-help">{tr('settings.personalHoursHelp')}</p>
            {invalidHours && <p role="alert" className="hint-warn-inline">{tr('settings.personalHoursInvalid')}</p>}
          </>}
          {draft.transport === 'platform' && <>
            <label className="personal-substitute-field">
              <FieldTitle help={tr('settings.personalSubstituteReplyFormatHelp')}>{tr('settings.personalSubstituteReplyFormat')}</FieldTitle>
              <select data-testid="personal-substitute-reply-format" aria-label={tr('settings.personalSubstituteReplyFormat')}
                value={draft.replyFormat} disabled={controlsDisabled} onChange={event => {
                  const value = event.currentTarget.value;
                  if (isPersonalSubstituteReplyFormat(value)) patch({ replyFormat: value });
                }}>
                <option value="legacy">{tr('settings.personalSubstituteFormatLegacy')}</option>
                <option value="card">{tr('settings.personalSubstituteFormatCard')}</option>
                <option value="post">{tr('settings.personalSubstituteFormatPost')}</option>
              </select>
            </label>
          </>}
          <label className="personal-substitute-field">
            <FieldTitle help={tr('settings.personalSubstituteSignatureHelp')}>{tr('settings.personalSubstituteSignature')}</FieldTitle>
            <textarea rows={2} maxLength={OWNER_SEND_SIGNATURE_MAX} data-testid="personal-substitute-signature" aria-label={tr('settings.personalSubstituteSignature')} value={draft.ownerSendSignature} disabled={controlsDisabled} onChange={event => {
              const nextValue = event.currentTarget.value;
              patch({ ownerSendSignature: nextValue });
            }} />
          </label>
          {draft.enabled ? (
            <div className="personal-substitute-reaction-panel" data-testid="personal-substitute-reaction-panel">
              <ToggleRow
                title={tr('settings.personalSubstituteNativeP2pReactions')}
                help={tr('settings.personalSubstituteNativeP2pReactionsHelp')}
                checked={draft.nativeP2pReactionReceipts}
                disabled={controlsDisabled}
                dataAction="personal-substitute-native-p2p-reactions"
                onChange={nativeP2pReactionReceipts => patch({ nativeP2pReactionReceipts })}
              />
              {draft.nativeP2pReactionReceipts ? (
                <>
                  <div className="personal-substitute-reaction-fields">
                    <ReactionEmojiField
                      field="nativeP2pReactionEmoji"
                      role="processing"
                      title={<FieldTitle help={tr('settings.personalSubstituteNativeP2pEmojiHelp')}>{tr('settings.personalSubstituteNativeP2pEmoji')}</FieldTitle>}
                      value={draft.nativeP2pReactionEmoji}
                      defaultCode={DEFAULT_NATIVE_P2P_REACTION_EMOJI}
                      disabled={controlsDisabled}
                      inputId="ps-native-p2p-emoji"
                      inputTestId="personal-substitute-native-p2p-emoji"
                      inputAriaLabel={tr('settings.personalSubstituteNativeP2pEmoji')}
                      helpText={tr('settings.personalSubstituteNativeP2pEmojiHelp')}
                      invalidText={tr('settings.personalSubstituteNativeP2pEmojiInvalid')}
                      validate={raw => PERSONAL_SUBSTITUTE_REACTION_EMOJI_RE.test(raw)}
                      onChange={nativeP2pReactionEmoji => patch({ nativeP2pReactionEmoji })}
                    />
                    <ReactionEmojiField
                      field="nativeP2pDoneReactionEmoji"
                      role="done"
                      title={<FieldTitle help={tr('settings.personalSubstituteNativeP2pDoneEmojiHelp')}>{tr('settings.personalSubstituteNativeP2pDoneEmoji')}</FieldTitle>}
                      value={draft.nativeP2pDoneReactionEmoji}
                      defaultCode={DEFAULT_NATIVE_P2P_DONE_REACTION_EMOJI}
                      allowDisableEmpty
                      disabled={controlsDisabled}
                      inputId="ps-native-p2p-done-emoji"
                      inputTestId="personal-substitute-native-p2p-done-emoji"
                      inputAriaLabel={tr('settings.personalSubstituteNativeP2pDoneEmoji')}
                      helpText={tr('settings.personalSubstituteNativeP2pDoneEmojiHelp')}
                      invalidText={tr('settings.personalSubstituteNativeP2pDoneEmojiInvalid')}
                      validate={raw => PERSONAL_SUBSTITUTE_REACTION_EMOJI_RE.test(raw)}
                      onChange={nativeP2pDoneReactionEmoji => patch({ nativeP2pDoneReactionEmoji })}
                    />
                  </div>
                  <p className="settings-help personal-substitute-reaction-docs">
                    {tr('reactionEmoji.codeHelp')}{' '}
                    <a
                      href={feishuReactionDocsUrl(locale)}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-testid="personal-substitute-reaction-docs"
                      data-reaction-emoji-docs
                    >{tr('reactionEmoji.docs')}</a>
                  </p>
                </>
              ) : null}
            </div>
          ) : null}
        </fieldset>

      <fieldset className="personal-substitute-group personal-substitute-advanced-launcher" data-group="advanced">
        <legend>{tr('settings.personalSubstituteAdvancedSummaryTitle')}</legend>
        <div>
          <p className="settings-help" data-testid="personal-substitute-advanced-summary">{advancedSummary}</p>
        </div>
        <button
          type="button"
          className="secondary"
          data-testid="personal-substitute-advanced-open"
          data-action="open-personal-substitute-advanced"
          aria-haspopup="dialog"
          aria-controls={advancedDialogId}
          aria-expanded={advancedOpen}
          disabled={controlsDisabled}
          onClick={() => setAdvancedOpen(true)}
        >
          {tr('settings.personalSubstituteAdvancedOpen')}
        </button>
      </fieldset>
      </div>

      <ModalDialog
        id={advancedDialogId}
        open={advancedOpen}
        className="personal-substitute-advanced-dialog"
        data-testid="personal-substitute-advanced"
        data-state={advancedOpen ? 'open' : 'closed'}
        aria-modal="true"
        aria-labelledby={advancedTitleId}
        aria-describedby={advancedDescriptionId}
        onClose={() => setAdvancedOpen(false)}
        onRequestClose={() => setAdvancedOpen(false)}
        onOpen={dialog => {
          const body = dialog.querySelector<HTMLElement>('.personal-substitute-advanced-body');
          if (body) body.scrollTop = 0;
        }}
      >
        <div className="personal-substitute-advanced-header">
          <div>
            <h2 id={advancedTitleId}>{tr('settings.personalSubstituteAdvancedTitle')}</h2>
            <p id={advancedDescriptionId} className="settings-help">{tr('settings.personalSubstituteAdvancedHelp')}</p>
          </div>
          <button
            type="button"
            className="icon-button personal-substitute-advanced-close"
            data-testid="personal-substitute-advanced-close"
            data-action="close-personal-substitute-advanced"
            aria-label={tr('settings.personalSubstituteAdvancedClose')}
            title={tr('settings.personalSubstituteAdvancedClose')}
            autoFocus
            onClick={() => setAdvancedOpen(false)}
          >
            <span aria-hidden="true">×</span>
          </button>
        </div>
        <div className="personal-substitute-advanced-body">
          <div className="personal-substitute-policy-grid">

        <fieldset className="personal-substitute-group personal-substitute-group-scopes" data-group="scopes">
          <legend>{tr('settings.personalSubstituteScopesGroup')}</legend>
          <p className="settings-help">{tr('settings.personalSubstituteScopesGroupHelp')}</p>
          {draft.targetBotAppId && draft.transport === 'platform' && selectedBot && draft.enableGroup && !draft.inboundTransport ? (
            <div className={`personal-substitute-owner-follow ${selectedBot.ownerGroupFollow.enabled ? 'is-ready' : 'is-unavailable'}`}
              data-testid="personal-substitute-owner-follow" data-enabled={selectedBot.ownerGroupFollow.enabled}>
              <strong>{tr('settings.personalSubstituteFollowTitle')}</strong>
              <span>{selectedBot.ownerGroupFollow.enabled ? tr('settings.personalSubstituteFollowEnabled') : tr('settings.personalSubstituteFollowDisabledShort')}</span>
              {!selectedBot.ownerGroupFollow.enabled ? <p className="personal-substitute-owner-follow-detail">{tr('settings.personalSubstituteFollowDisabled')}</p> : null}
              <p className="settings-help">{tr('settings.personalSubstituteFollowHelp')}</p>
              {!selectedBot.ownerGroupFollow.enabled ? (
                <a className="btn-link" data-testid="personal-substitute-follow-open" href={botDefaultsHref({ bot: selectedBot.larkAppId, section: 'oncall-owner-group-follow' })}>
                  {tr('settings.personalSubstituteFollowOpen')}
                </a>
              ) : null}
              <p className="settings-help">{tr('settings.personalSubstituteFollowScopeHelp')}</p>
            </div>
          ) : null}
          <div className="personal-substitute-toggle-grid">
            <ToggleRow
              title={tr('settings.personalSubstituteOwnerDmStreamingCard')}
              checked={draft.ownerDmStreamingCard}
              disabled={controlsDisabled}
              dataAction="personal-substitute-owner-dm-streaming-card"
              onChange={ownerDmStreamingCard => patch({ ownerDmStreamingCard, disableControlCard: !ownerDmStreamingCard })}
            />
          </div>
          <div className="personal-substitute-two-column">
            <div className="settings-field-row">
              <FieldTitle>{tr('settings.personalSubstituteChatScope')}</FieldTitle>
              <select aria-label={tr('settings.personalSubstituteChatScope')} data-testid="personal-substitute-chat-scope" value={draft.chatScope} disabled={controlsDisabled} onChange={event => {
                const nextValue = event.currentTarget.value as PersonalSubstituteSettingsValue['chatScope'];
                patch({ chatScope: nextValue });
              }}>
                <option value="all">{tr('settings.personalSubstituteChatScopeAll')}</option>
                <option value="allowlist">{tr('settings.personalSubstituteChatScopeAllowlist')}</option>
                <option value="blocklist">{tr('settings.personalSubstituteChatScopeBlocklist')}</option>
              </select>
            </div>
            <div className="settings-field-row">
              <FieldTitle>{tr('settings.personalSubstituteReplyMode')}</FieldTitle>
              <select aria-label={tr('settings.personalSubstituteReplyMode')} data-testid="personal-substitute-reply-mode" value={draft.replyMode} disabled={controlsDisabled} onChange={event => {
                const nextValue = event.currentTarget.value as 'thread' | 'quote';
                patch({ replyMode: nextValue });
              }}>
                <option value="thread">{tr('settings.personalSubstituteReplyModeThread')}</option>
                <option value="quote">{tr('settings.personalSubstituteReplyModeQuote')}</option>
              </select>
            </div>
            <div className="settings-field-row">
              <FieldTitle>{tr('settings.personalSubstituteDmReplyMode')}</FieldTitle>
              <select aria-label={tr('settings.personalSubstituteDmReplyMode')} data-testid="personal-substitute-dm-reply-mode"
                value={draft.dmReplyMode ?? ''} disabled={controlsDisabled} onChange={event => {
                  const value = event.currentTarget.value;
                  if (value === '') patch({ dmReplyMode: null });
                  else if (isPersonalSubstituteDmReplyMode(value)) patch({ dmReplyMode: value });
                }}>
                <option value="">{tr('settings.personalSubstituteDmLegacy')}</option>
                <option value="plain">{tr('settings.personalSubstituteDmPlain')}</option>
                <option value="quote">{tr('settings.personalSubstituteReplyModeQuote')}</option>
                <option value="thread">{tr('settings.personalSubstituteReplyModeThread')}</option>
              </select>
              <p className="settings-help">{tr('settings.personalSubstituteReplyModeHelp')}</p>
            </div>
            {listField('chats', tr('settings.personalSubstituteChats'), tr('settings.personalSubstituteChatsHelp'), 'oc_xxx\noc_yyy')}
            {listField('excludedChats', tr('settings.personalSubstituteExcludedChats'), tr('settings.personalSubstituteExcludedChatsHelp'), 'oc_xxx\noc_yyy')}
            {listField('alwaysOnChats', tr('settings.personalAlwaysOnChats'), tr('settings.personalAlwaysOnChatsHelp'), 'oc_xxx\noc_yyy')}
          </div>

          <div className="personal-substitute-targets">
            <FieldTitle help={tr('settings.personalSubstituteTargetsHelp')}>{tr('settings.personalSubstituteTargets')}</FieldTitle>
            <p className="settings-help">{tr('settings.personalSubstituteTargetsRuntimeHelp')}</p>
            {targetRows.map((row, index) => (
              <div
                className="personal-substitute-target-row"
                data-testid={`personal-substitute-target-row-${index}`}
                data-id-field={row.idField}
                data-auto-owner={row.autoOwnerSource ?? ''}
                key={row.key}
              >
                <select
                  aria-label={`${tr('settings.personalSubstituteTargetIdType')} ${index + 1}`}
                  data-input={`personalSubstitute.targets.${index}.type`}
                  value={row.idField}
                  disabled={controlsDisabled}
                  onChange={event => {
                    const nextField = event.currentTarget.value as TargetIdField;
                    resolveEpochs.current.set(row.key, (resolveEpochs.current.get(row.key) ?? 0) + 1);
                    resolutionInFlight.current.delete(row.key);
                    updateTargetRows(rows => rows.map(current => current.key === row.key ? {
                      ...current,
                      idField: nextField,
                      idValue: current.persisted[nextField] ?? '',
                      autoOwnerSource: undefined,
                      autoOwnerInvalid: undefined,
                      resolving: false,
                      resolution: undefined,
                    } : current));
                  }}
                >
                  {TARGET_ID_FIELDS.map(field => <option key={field} value={field}>{tr(`settings.personalSubstituteTargetType.${field}`)}</option>)}
                </select>
                <input
                  type="text"
                  aria-label={`${tr('settings.personalSubstituteTargetIdValue')} ${index + 1}`}
                  data-input={`personalSubstitute.targets.${index}.id`}
                  value={row.idValue}
                  disabled={controlsDisabled}
                  onChange={event => {
                    const nextValue = event.currentTarget.value;
                    resolveEpochs.current.set(row.key, (resolveEpochs.current.get(row.key) ?? 0) + 1);
                    resolutionInFlight.current.delete(row.key);
                    updateTargetRows(rows => rows.map(current => current.key === row.key ? {
                      ...current,
                      idValue: nextValue,
                      autoOwnerSource: undefined,
                      autoOwnerInvalid: undefined,
                      resolving: false,
                      resolution: undefined,
                    } : current));
                  }}
                  onBlur={() => { if (row.idValue.trim()) void resolveTargetRow(row.key); }}
                />
                <input
                  type="text"
                  aria-label={`${tr('settings.personalSubstituteTargetName')} ${index + 1}`}
                  data-input={`personalSubstitute.targets.${index}.name`}
                  placeholder={tr('settings.personalSubstituteTargetNamePlaceholder')}
                  value={row.name}
                  disabled={controlsDisabled}
                  onChange={event => {
                    const nextValue = event.currentTarget.value;
                    updateTargetRows(rows => rows.map(current => current.key === row.key ? {
                      ...current,
                      name: nextValue,
                      ...(current.resolution?.ok ? { resolution: { ...current.resolution, name: nextValue } } : {}),
                    } : current));
                  }}
                />
                <button
                  type="button"
                  className="secondary personal-substitute-target-resolve"
                  data-action="personal-substitute-target-resolve"
                  data-testid={`personal-substitute-target-resolve-${index}`}
                  disabled={controlsDisabled || !draft.targetBotAppId || !row.idValue.trim() || row.resolving}
                  onClick={() => void resolveTargetRow(row.key)}
                >
                  {row.resolving ? tr('settings.personalSubstituteTargetResolving') : tr('settings.personalSubstituteTargetResolve')}
                </button>
                <button type="button" className="icon-button" data-action="personal-substitute-target-remove" aria-label={`${tr('settings.personalSubstituteTargetRemove')} ${index + 1}`} disabled={controlsDisabled} onClick={() => updateTargetRows(rows => rows.filter(current => current.key !== row.key))}>
                  <span aria-hidden="true">×</span>
                </button>
                {row.autoOwnerSource || row.resolving || row.resolution ? (
                  <div
                    className={`personal-substitute-target-resolution ${row.resolution?.ok === false ? 'is-error' : 'is-ok'}`}
                    data-testid={`personal-substitute-target-resolution-${index}`}
                    data-resolution={row.resolving ? 'resolving' : row.resolution?.ok === false ? 'error' : 'ok'}
                    role={row.resolution?.ok === false ? 'alert' : 'status'}
                  >
                    {row.resolution?.avatarUrl ? <img src={row.resolution.avatarUrl} alt="" /> : null}
                    <span>
                      {row.autoOwnerSource
                        ? tr(row.autoOwnerSource === 'bot'
                          ? 'settings.personalSubstituteAutoOwnerBot'
                          : 'settings.personalSubstituteAutoOwnerDeployment')
                        : row.resolving
                          ? tr('settings.personalSubstituteTargetResolving')
                          : targetResolutionText(row.resolution!)}
                    </span>
                    {row.resolution?.detail ? <small>{row.resolution.detail}</small> : null}
                  </div>
                ) : null}
              </div>
            ))}
            <div className="personal-substitute-target-actions">
              <button type="button" className="secondary" data-action="refresh-personal-substitute-owner" disabled={controlsDisabled || !draft.targetBotAppId || ownerRefresh.kind === 'refreshing'} onClick={() => void refreshOwnerIdentity()}>
                {ownerRefresh.kind === 'refreshing'
                  ? tr('settings.personalSubstituteOwnerRefreshing')
                  : tr('settings.personalSubstituteOwnerRefresh')}
              </button>
              <button type="button" className="secondary" data-action="personal-substitute-target-add" disabled={controlsDisabled} onClick={() => updateTargetRows(rows => [...rows, makeTargetRow({ openId: '' })])}>
                {tr('settings.personalSubstituteTargetAdd')}
              </button>
            </div>
            {ownerRefresh.kind === 'error' ? <p className="hint-warn-inline" role="alert">{tr('settings.personalSubstituteOwnerRefreshFailed', { detail: ownerRefresh.detail ?? '' })}</p> : null}
          </div>

          <div className="personal-substitute-two-column">
            <PersonalSubstituteSenderIdentities
              key={`trusted-${senderEditorEpoch}`}
              field="trustedSenderOpenIds"
              targetBotAppId={draft.targetBotAppId}
              values={draft.trustedSenderOpenIds}
              disabled={controlsDisabled}
              label={tr('settings.personalSubstituteTrustedSenders')}
              help={tr('settings.personalSubstituteTrustedSendersHelp')}
              onChange={trustedSenderOpenIds => patch({ trustedSenderOpenIds })}
            />
            <PersonalSubstituteSenderIdentities
              key={`ignored-${senderEditorEpoch}`}
              field="ignoredSenderOpenIds"
              targetBotAppId={draft.targetBotAppId}
              values={draft.ignoredSenderOpenIds}
              disabled={controlsDisabled}
              label={tr('settings.personalSubstituteIgnoredSenders')}
              help={tr('settings.personalSubstituteIgnoredSendersHelp')}
              onChange={ignoredSenderOpenIds => patch({ ignoredSenderOpenIds })}
            />
          </div>
          <ToggleRow title={tr('settings.personalSubstituteIgnoreMutual')} help={tr('settings.personalSubstituteIgnoreMutualHelp')} checked={draft.ignoreMentionsBetweenTargets} disabled={controlsDisabled} dataAction="personal-substitute-ignore-mutual" onChange={ignoreMentionsBetweenTargets => patch({ ignoreMentionsBetweenTargets })} />
        </fieldset>

        <fieldset className="personal-substitute-group" data-group="triggers">
          <legend>{tr('settings.personalSubstituteTriggersGroup')}</legend>
          <p className="settings-help">{tr('settings.personalSubstituteTriggersGroupHelp')}</p>
          {listField('keywords', tr('settings.personalSubstituteKeywords'), tr('settings.personalSubstituteKeywordsHelp'))}
          <label className="personal-substitute-field">
            <FieldTitle help={tr('settings.personalProgressReminderHelp')}>{tr('settings.personalProgressReminder')}</FieldTitle>
            <input type="number" min={0} max={MAX_PROGRESS_REMINDER_SEC} step={1}
              data-testid="personal-substitute-progress-reminder" disabled={controlsDisabled}
              value={Number.isFinite(draft.progressReminderSec) ? draft.progressReminderSec : ''}
              onChange={event => patch({ progressReminderSec: event.currentTarget.valueAsNumber })} />
            {validation === 'reminder' && <span role="alert">{tr('settings.personalProgressReminderInvalid')}</span>}
          </label>
        </fieldset>

        <fieldset className="personal-substitute-group" data-group="duty">
          <legend>{tr('settings.personalSubstituteDutyGroup')}</legend>
          <p className="settings-help">{tr('settings.personalSubstituteDutyGroupHelp')}</p>
          <ToggleRow title={tr('settings.personalSubstituteDutyEnabled')} checked={draft.dutyMode.enabled} disabled={controlsDisabled} dataAction="personal-substitute-duty-enabled" onChange={enabled => patchDuty({ enabled })} />
          <label className="personal-substitute-field">
            <FieldTitle help={tr('settings.personalSubstituteDutyUntilHelp')}>{tr('settings.personalSubstituteDutyUntil')}</FieldTitle>
            <input
              type="datetime-local"
              data-testid="personal-substitute-duty-until"
              aria-label={tr('settings.personalSubstituteDutyUntil')}
              value={dateTimeLocalValue(draft.dutyMode.until)}
              disabled={controlsDisabled}
              onChange={event => {
                const raw = event.currentTarget.value;
                const until = raw ? Date.parse(raw) : undefined;
                patchDuty({ until: until !== undefined && Number.isSafeInteger(until) && until >= 0 ? until : undefined });
              }}
            />
          </label>
          <ToggleRow title={tr('settings.personalSubstituteDutyMentionBypass')} checked={draft.dutyMode.allowMentionWithoutPrefix} disabled={controlsDisabled || !draft.dutyMode.enabled} dataAction="personal-substitute-duty-mention-bypass" onChange={allowMentionWithoutPrefix => patchDuty({ allowMentionWithoutPrefix })} />
          <ToggleRow title={tr('settings.personalSubstituteDutyDmBypass')} checked={draft.dutyMode.allowDmWithoutPrefix} disabled={controlsDisabled || !draft.dutyMode.enabled} dataAction="personal-substitute-duty-dm-bypass" onChange={allowDmWithoutPrefix => patchDuty({ allowDmWithoutPrefix })} />
          <label className="personal-substitute-field">
            <FieldTitle help={tr('settings.personalSubstitutePresenceHelp')}>{tr('settings.personalSubstitutePresence')}</FieldTitle>
            <input
              type="number"
              min={0}
              max={PERSONAL_SUBSTITUTE_OWNER_PRESENCE_MAX_MINUTES}
              step={1}
              data-testid="personal-substitute-presence"
              aria-label={tr('settings.personalSubstitutePresence')}
              value={presenceDraft}
              disabled={controlsDisabled}
              onChange={event => {
                const nextValue = event.currentTarget.value;
                setMigrationPolicyEdited(true);
                setPresenceDraft(nextValue);
              }}
            />
          </label>
          <ToggleRow title={tr('settings.personalSubstitutePresencePrefixBypass')} checked={draft.explicitPrefixBypassesPresencePause} disabled={controlsDisabled} dataAction="personal-substitute-presence-prefix-bypass" onChange={explicitPrefixBypassesPresencePause => patch({ explicitPrefixBypassesPresencePause })} />
          <div className="personal-substitute-two-column">
            <label className="personal-substitute-field">
              <FieldTitle help={tr('settings.personalSubstitutePauseCommandHelp')}>{tr('settings.personalSubstitutePauseCommand')}</FieldTitle>
              <input type="text" maxLength={PERSONAL_SUBSTITUTE_PREFIX_MAX} data-testid="personal-substitute-pause-command" aria-label={tr('settings.personalSubstitutePauseCommand')} value={draft.pauseCommand} disabled={controlsDisabled} onChange={event => {
                const nextValue = event.currentTarget.value;
                patch({ pauseCommand: nextValue });
              }} />
            </label>
            <label className="personal-substitute-field">
              <FieldTitle help={tr('settings.personalSubstituteResumeCommandHelp')}>{tr('settings.personalSubstituteResumeCommand')}</FieldTitle>
              <input type="text" maxLength={PERSONAL_SUBSTITUTE_PREFIX_MAX} data-testid="personal-substitute-resume-command" aria-label={tr('settings.personalSubstituteResumeCommand')} value={draft.resumeCommand} disabled={controlsDisabled} onChange={event => {
                const nextValue = event.currentTarget.value;
                patch({ resumeCommand: nextValue });
              }} />
            </label>
          </div>
        </fieldset>

        <fieldset className="personal-substitute-group personal-substitute-group-safety" data-group="safety">
          <legend>{tr('settings.personalSubstituteSafetyGroup')}</legend>
          <p className="settings-help">{tr('settings.personalSubstituteSafetyGroupHelp')}</p>
          <label className="personal-substitute-field">
            <FieldTitle help={tr('settings.personalSubstituteCustomPromptHelp')}>{tr('settings.personalSubstituteCustomPrompt')}</FieldTitle>
            <textarea rows={5} maxLength={PERSONAL_SUBSTITUTE_PROMPT_MAX} data-testid="personal-substitute-custom-prompt" aria-label={tr('settings.personalSubstituteCustomPrompt')} value={draft.customPrompt} disabled={controlsDisabled} onChange={event => {
              const nextValue = event.currentTarget.value;
              patch({ customPrompt: nextValue });
            }} />
          </label>
          <p className="settings-help" data-testid="personal-substitute-external-policy">{tr('settings.personalSubstituteExternalReadOnlyHelp')}</p>
        </fieldset>
          </div>
        </div>
        <footer className="personal-substitute-advanced-footer">
          <p className="settings-help">{tr('settings.personalSubstituteAdvancedFooter')}</p>
          <button type="button" className="secondary" data-action="close-personal-substitute-advanced-footer" onClick={() => setAdvancedOpen(false)}>
            {tr('settings.personalSubstituteAdvancedDone')}
          </button>
        </footer>
      </ModalDialog>

      <div className="personal-substitute-validation" data-testid="personal-substitute-validation" data-validation={validation ?? 'valid'} aria-live="polite">
        {validation === 'pluginError' && pluginError && <p className="hint-warn-inline">{tr(`settings.saveError.${pluginError}`)}</p>}
        {validation === 'presence' ? <p className="hint-warn-inline">{tr('settings.personalSubstitutePresenceInvalid', { max: PERSONAL_SUBSTITUTE_OWNER_PRESENCE_MAX_MINUTES })}</p> : null}
        {validation === 'openIds' ? <p className="hint-warn-inline">{tr('settings.personalSubstituteOpenIdsInvalid')}</p> : null}
        {conflict && <p role="alert" className="hint-warn-inline">{tr('settings.ownerDraftConflict')}</p>}
        {validation === 'ownerRefresh' ? <p className="hint-warn-inline">{tr('settings.personalSubstituteOwnerRefreshSaveBlocked')}</p> : null}
        {validation === 'target' ? <p className="hint-warn-inline">{tr('settings.personalSubstituteTargetRequired')}</p> : null}
        {validation === 'resolving' ? <p className="hint-warn-inline">{tr('settings.personalSubstituteTargetResolving')}</p> : null}
        {validation === 'targetResolution' ? <p className="hint-warn-inline">{tr('settings.personalSubstituteEmailResolutionRequired')}</p> : null}
        {validation === 'targets' ? <p className="hint-warn-inline">{tr('settings.personalSubstituteTargetsRequired')}</p> : null}
        {validation === 'nativeOwner' ? <p className="hint-warn-inline">{tr('settings.personalSubstituteNativeP2pOwnerRequired')}</p> : null}
        {validation === 'nativeEmoji' ? (
          <p className="hint-warn-inline">
            {tr(doneEmojiInvalid && !processingEmojiInvalid
              ? 'settings.personalSubstituteNativeP2pDoneEmojiInvalid'
              : 'settings.personalSubstituteNativeP2pEmojiInvalid')}
          </p>
        ) : null}
        {validation === 'commands' ? <p className="hint-warn-inline">{tr('settings.personalSubstituteCommandsInvalid', { detail: commandError ?? '' })}</p> : null}
        {validation === 'platformChecking' ? <p className="hint-warn-inline">{tr('settings.personalSubstitutePlatformChecking')}</p> : null}
        {validation === 'platformUnavailable' ? <p className="hint-warn-inline">{tr('settings.personalSubstitutePlatformSaveUnavailable')}</p> : null}
        {validation === 'platformUnsupported' ? <p className="hint-warn-inline">{tr('settings.personalSubstitutePlatformSendUnsupported')}</p> : null}
        {validation === 'platformIdentity' ? <p className="hint-warn-inline">{tr('settings.personalSubstitutePlatformOwnerIdentityRequired')}</p> : null}
        {validation === 'platformAuthorization' ? <p className="hint-warn-inline">{tr('settings.personalSubstitutePlatformOwnerAuthorizationRequired')}</p> : null}
      </div>
      <div className="personal-substitute-actions">
        <span className="settings-help" data-testid="personal-substitute-draft-state">
          {props.saving
            ? tr('settings.personalSubstituteSaving')
            : dirty
              ? tr('settings.personalSubstituteUnsaved')
              : tr('settings.personalSubstituteSaved')}
        </span>
        {dirty ? (
          <button type="button" className="secondary" data-action="reset-personal-substitute" disabled={controlsDisabled} onClick={() => {
            setSenderEditorEpoch(epoch => epoch + 1);
            ownerRefreshEpoch.current += 1;
            setBase(props.value);
            setDraft(props.value);
            setTargetRows(rowsFromValue(props.value));
            setOwnerRefresh({ kind: 'idle' });
            setPresenceDraft(String(props.value.ownerPresencePauseMinutes));
            setMigrationPolicyEdited(false);
          }}>
            {tr(conflict ? 'settings.ownerReload' : 'settings.personalSubstituteReset')}
          </button>
        ) : null}
        <button
          type="button"
          className="primary"
          data-action="save-personal-substitute"
          data-testid="personal-substitute-save"
          data-save-state={props.saving ? 'saving' : dirty ? 'dirty' : 'saved'}
          disabled={controlsDisabled || conflict || !dirty || validation !== null || targetsResolving}
          onClick={() => {
            if (!controlsDisabled && !conflict && dirty && validation === null && !targetsResolving) {
              const expansion = loosensGuestAccess(
                withTargetPolicy(savedConfig, base), withTargetPolicy(candidate, draft),
              ) || widensPersonalSubstituteAudience(savedConfig, candidate);
              if (expansion && !window.confirm(tr('settings.personalSubstituteConfirmExpansion'))) return;
              void props.onSave({
                ...candidate, revision: base.revision,
                ...(base.inboundTransport && !candidate.inboundTransport ? { inboundTransport: null } : {}),
                ...(draft.nativeP2pReactionEmoji.trim() === '' ? { nativeP2pReactionEmoji: null } : {}),
                ...(expansion ? { confirmAccessExpansion: true } : {}),
              });
            }
          }}
        >
          {props.saving ? tr('settings.personalSubstituteSaving') : tr('settings.personalSubstituteSave')}
        </button>
      </div>
    </div>
  );
}
