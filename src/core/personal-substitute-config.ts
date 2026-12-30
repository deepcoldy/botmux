import type { SubstituteTarget } from '../bot-registry.js';
import type { SubstituteTriggerIdentity } from '../types.js';
import { COMMANDS } from './command-schema.js';
import { normalizeOwnerSendSignature, OWNER_SEND_SIGNATURE_MAX } from './owner-send-signature.js';
import { normalizeSubstituteMode } from '../services/substitute-mode-normalize.js';
import { isUsableOpenId } from '../utils/open-id.js';

export const DEFAULT_PROGRESS_REMINDER_SEC = 0;
export const MAX_PROGRESS_REMINDER_SEC = 7200;
export function validProgressReminderSec(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_PROGRESS_REMINDER_SEC;
}

export const PERSONAL_SUBSTITUTE_PROMPT_MAX = 4_000;
export const PERSONAL_SUBSTITUTE_PREFIX_MAX = 32;
export const PERSONAL_SUBSTITUTE_OWNER_PRESENCE_MAX_MINUTES = 1_440;
export const DEFAULT_PERSONAL_SUBSTITUTE_TRIGGER_PREFIXES = ['/ai', '!ai'] as const;
export const DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE = '本条消息由AI回答';
export const DEFAULT_NATIVE_P2P_REACTION_EMOJI = 'Get';
export const DEFAULT_NATIVE_P2P_DONE_REACTION_EMOJI = 'DONE';
export const PERSONAL_SUBSTITUTE_REACTION_EMOJI_RE = /^[A-Za-z0-9_]{1,128}$/;

export interface ResolvedPersonalSubstituteReactionConfig {
  enabled: boolean;
  processingEmoji: string;
  /** `null` when explicitly disabled with `""`; defaults to `'DONE'` when omitted. */
  doneEmoji: string | null;
}

/** Resolve unified personal-substitute status reaction config.
 * - Omitted `nativeP2pReactionReceipts` defaults to `true`.
 * - Omitted `nativeP2pReactionEmoji` defaults to `'Get'`.
 * - Omitted `nativeP2pDoneReactionEmoji` defaults to `'DONE'` (zero-migration upgrade);
 *   explicit empty string `""` maps to `doneEmoji: null` (processing-only). */
export function resolvePersonalSubstituteReactionConfig(
  config?: Pick<
    PersonalSubstituteGlobalConfig,
    'nativeP2pReactionReceipts' | 'nativeP2pReactionEmoji' | 'nativeP2pDoneReactionEmoji'
  >,
): ResolvedPersonalSubstituteReactionConfig {
  const enabled = config?.nativeP2pReactionReceipts !== false;
  const processingEmoji = config?.nativeP2pReactionEmoji?.trim() || DEFAULT_NATIVE_P2P_REACTION_EMOJI;
  const rawDone = config?.nativeP2pDoneReactionEmoji;
  const doneEmoji = rawDone === undefined
    ? DEFAULT_NATIVE_P2P_DONE_REACTION_EMOJI
    : (rawDone.trim() || null);
  return { enabled, processingEmoji, doneEmoji };
}

/** Effective trigger tokens for storage projection and runtime admission.
 * An explicit empty list is a supported "no prefix" policy and must survive
 * every read; only a missing field falls back to the legacy defaults. */
export function effectivePersonalSubstituteTriggerPrefixes(
  config: Pick<PersonalSubstituteGlobalConfig, 'triggerPrefixes'> | undefined,
): string[] {
  return config?.triggerPrefixes ?? [...DEFAULT_PERSONAL_SUBSTITUTE_TRIGGER_PREFIXES];
}

/** Independent scene rules fall back field-by-field to the legacy shared list.
 * An explicit empty override remains meaningful and never resurrects defaults. */
export function effectivePersonalSubstituteSceneTriggerPrefixes(
  config: Pick<PersonalSubstituteGlobalConfig, 'triggerPrefixes' | 'groupTriggerPrefixes' | 'dmTriggerPrefixes'> | undefined,
  chatType: 'group' | 'p2p',
): string[] {
  const override = chatType === 'group' ? config?.groupTriggerPrefixes : config?.dmTriggerPrefixes;
  return override ?? effectivePersonalSubstituteTriggerPrefixes(config);
}

export function requiresPersonalSubstitutePrefix(
  config: Pick<PersonalSubstituteGlobalConfig, 'triggerPrefixes' | 'groupTriggerPrefixes' | 'dmTriggerPrefixes'
    | 'groupRequirePrefix' | 'dmRequirePrefix'>,
  scene: 'group' | 'p2p',
): boolean {
  return effectivePersonalSubstituteSceneTriggerPrefixes(config, scene).length > 0
    && (scene === 'group' ? config.groupRequirePrefix : config.dmRequirePrefix) !== false;
}

/** A self reply can beat its receipt. The reader must be able to recognize
 * the same literal marker on the wire, even before any receipt is available. */
export function hasFixedSelfChatSignature(config: Pick<PersonalSubstituteGlobalConfig, 'ownerSendSignature'>): boolean {
  const value = normalizeOwnerSendSignature(config.ownerSendSignature ?? DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE);
  return !!value && !value.includes('{{') && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
}

export function unprefixedPluginError(config: Pick<PersonalSubstituteGlobalConfig,
  'enableGroup' | 'enableDm' | 'transport' | 'inboundTransport' | 'ownerSendSignature'
  | 'allowExternal' | 'groupRequirePrefix' | 'dmRequirePrefix' | 'triggerPrefixes' | 'groupTriggerPrefixes' | 'dmTriggerPrefixes'>) {
  if (config.transport !== 'platform' || (config.inboundTransport !== 'plugin' && config.inboundTransport !== 'auto')) return;
  const dm = config.enableDm !== false && !requiresPersonalSubstitutePrefix(config, 'p2p');
  if (config.allowExternal && (dm || (config.enableGroup !== false && !requiresPersonalSubstitutePrefix(config, 'group')))) {
    return 'personalSubstitute_unprefixed_internal_required';
  }
  // Self chat shares the DM scope. A plugin may bind it after this save.
  if (dm && !hasFixedSelfChatSignature(config)) {
    return 'personalSubstitute_self_chat_signature_required';
  }
}

export interface PersonalSubstituteDutyMode {
  enabled: boolean;
  /** Epoch milliseconds. At and after this instant the ordinary gates apply again. */
  until?: number;
  allowMentionWithoutPrefix?: boolean;
  allowDmWithoutPrefix?: boolean;
}

/** Machine-wide owner-identity substitute policy. Missing fields deliberately
 * stay missing on disk; runtime defaults live in personal-substitute-runtime. */
export type PersonalSubstituteTransport = 'plugin' | 'platform';
/** Native P2P is a per-turn delivery choice, never a value of the legacy global
 * transport field. Group/plugin/platform configuration therefore stays intact. */
export type PersonalSubstituteOwnerTransport = PersonalSubstituteTransport | 'private-bot';
export type PersonalSubstituteInboundTransport = PersonalSubstituteTransport | 'auto';
export type PersonalSubstituteDmReplyMode = 'plain' | 'quote' | 'thread';
export type PersonalSubstituteReplyFormat = 'legacy' | 'post' | 'card';
export const DEFAULT_PERSONAL_SUBSTITUTE_REPLY_FORMAT = 'post' satisfies PersonalSubstituteReplyFormat;

export function isPersonalSubstituteReplyFormat(value: unknown): value is PersonalSubstituteReplyFormat {
  return value === 'legacy' || value === 'post' || value === 'card';
}

export function isPersonalSubstituteDmReplyMode(value: unknown): value is PersonalSubstituteDmReplyMode {
  return value === 'plain' || value === 'quote' || value === 'thread';
}

/** A single human owner is the only identity allowed to exempt itself from
 * guest read-only restrictions. App targets and distinct owner open_ids never
 * establish owner authority. Multiple records for the same open_id are alias
 * records, not multiple owners. */
export function boundOwner(targets: readonly SubstituteTriggerIdentity[]): string | undefined {
  return personalSubstituteUniqueOwnerTarget(targets)?.openId;
}

type UniqueOwnerTargetIdentity = {
  appId?: string;
  name?: string;
  openId?: string;
  userId?: string;
  unionId?: string;
};

/** Alias records for one human are merged into one canonical owner. Distinct
 * open_ids, conflicting shared aliases, malformed ids and mixed app targets
 * remain ambiguous and fail closed. */
export function personalSubstituteUniqueOwnerTarget<T extends UniqueOwnerTargetIdentity>(
  targets: readonly T[],
): T | undefined {
  if (targets.length === 0 || targets.some(target => target.appId?.trim())) return undefined;
  for (const target of targets) {
    const openId = target.openId?.trim();
    if (!isUsableOpenId(openId) || !openId.startsWith('ou_')) return undefined;
  }
  const openIds = new Set(targets.map(target => target.openId!.trim()));
  if (openIds.size !== 1) return undefined;

  const canonical: T = { ...targets[0] };
  for (const field of ['userId', 'unionId'] as const) {
    const values = new Set(
      targets
        .map(target => target[field]?.trim())
        .filter((value): value is string => !!value),
    );
    if (values.size > 1) return undefined;
    if (values.size === 1) canonical[field] = [...values][0] as T[typeof field];
  }
  const name = targets.map(target => target.name?.trim()).find(Boolean);
  if (name) canonical.name = name as T['name'];
  return canonical;
}

/** Shared by admission, queued work and the final send. One chat policy applies
 * to groups and every enabled human DM; peer authentication is a separate gate. */
export function personalSubstituteScopeRejection(
  config: PersonalSubstituteGlobalConfig, _chatType: 'p2p' | 'group',
  chatId: string, aliases: readonly string[],
): 'chat_blocked' | 'chat_not_allowed' | undefined {
  const matches = (ids?: string[]) => ids?.some(id => id === chatId || aliases.includes(id));
  if (matches(config.excludedChats)) return 'chat_blocked';
  return config.chatScope === 'allowlist' && !matches(config.chats) ? 'chat_not_allowed' : undefined;
}

export function personalSubstituteTransport(
  config: Pick<PersonalSubstituteGlobalConfig, 'transport'> | undefined,
): PersonalSubstituteTransport {
  return config?.transport ?? 'plugin';
}

/** Platform mode has no native P2P reader of its own: enabling DMs selects the
 * private-Bot reader automatically. The legacy flag remains the explicit
 * optional switch only for plugin mode, where native reads otherwise would
 * compete with the plugin bridge. Missing/false flags on old platform configs
 * therefore stay readable but no longer suppress activation. */
export function personalSubstituteNativeP2pActive(
  config: Pick<PersonalSubstituteGlobalConfig,
    'enabled' | 'enableDm' | 'transport' | 'nativeP2pEnabled'> | undefined,
): boolean {
  if (config?.enabled !== true || config.enableDm === false) return false;
  return personalSubstituteTransport(config) === 'platform' || config.nativeP2pEnabled === true;
}

/** Native groups follow the existing group scene and platform transport. There
 * is deliberately no second feature switch: group reads activate only where
 * owner delivery already uses the centralized send_as_user grant. */
export function personalSubstituteNativeGroupActive(
  config: Pick<PersonalSubstituteGlobalConfig, 'enabled' | 'enableGroup' | 'transport' | 'inboundTransport'> | undefined,
): boolean {
  return config?.enabled === true && config.enableGroup !== false
    && config.inboundTransport !== 'plugin'
    && personalSubstituteTransport(config) === 'platform';
}

/** Native intake and owner delivery are independent choices. Platform mode
 * reuses its approved send_as_user grant; only plugin/native direct mode needs
 * the private Bot's own high-sensitivity send grant. */
export function personalSubstituteNativeP2pOwnerTransport(
  config: Pick<PersonalSubstituteGlobalConfig, 'transport'> | undefined,
): 'platform' | 'private-bot' {
  return personalSubstituteTransport(config) === 'platform' ? 'platform' : 'private-bot';
}

export function isPersonalSubstituteInboundTransport(value: unknown): value is PersonalSubstituteInboundTransport {
  return value === 'plugin' || value === 'platform' || value === 'auto';
}

/** Keep absence on disk: legacy platform uses Bot WS, explicit platform requires user reads. */
export function personalSubstituteInboundTransport(
  config: Pick<PersonalSubstituteGlobalConfig, 'transport' | 'inboundTransport'> | undefined,
): PersonalSubstituteInboundTransport {
  return config?.inboundTransport ?? personalSubstituteTransport(config);
}

export interface PersonalSubstituteHours {
  enabled: boolean;
  /** Daily wall clock times in Beijing (UTC+8), end exclusive. */
  start: string;
  end: string;
  weekendAllDay?: boolean;
  additional?: Array<{ start: string; end: string }>;
}

export function validPersonalSubstituteHours(value: unknown): value is PersonalSubstituteHours {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { enabled, additional, weekendAllDay } = value as Partial<PersonalSubstituteHours>;
  const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  const valid = (range: unknown) => {
    if (!range || typeof range !== 'object' || Array.isArray(range)) return false;
    const { start, end } = range as Partial<PersonalSubstituteHours>;
    return typeof start === 'string' && clock.test(start)
      && typeof end === 'string' && clock.test(end) && start !== end;
  };
  return typeof enabled === 'boolean' && valid(value)
    && (weekendAllDay === undefined || typeof weekendAllDay === 'boolean')
    && (additional === undefined || (Array.isArray(additional) && additional.every(valid)));
}

export interface PersonalSubstituteGlobalConfig {
  enabled: boolean;
  /** Owner-message outbound transport. Missing is the legacy plugin bridge. */
  transport?: PersonalSubstituteTransport;
  inboundTransport?: PersonalSubstituteInboundTransport;
  targetBotAppId?: string;
  enableGroup?: boolean;
  enableDm?: boolean;
  chatScope?: 'all' | 'allowlist' | 'blocklist';
  chats?: string[];
  /** Exempts groups only from the daily time window, never from scope or mention checks. */
  alwaysOnChats?: string[];
  /** Sole owner, platform Bot WS, internal groups only. Empty disables the shortcut. */
  ownerBangChats?: string[];
  excludedChats?: string[];
  allowExternal?: boolean;
  targets?: SubstituteTarget[];
  replyMode?: 'thread' | 'quote';
  /** Eligible platform replies default to Markdown post; legacy remains an explicit opt-out. */
  replyFormat?: PersonalSubstituteReplyFormat;
  /** One notice per verified platform turn. Zero disables it. */
  progressReminderSec?: number;
  dmReplyMode?: PersonalSubstituteDmReplyMode;
  /** Send the turn's live streaming card only to the unique configured owner DM.
   * Missing means ON. The legacy negative switch remains an explicit OFF. */
  ownerDmStreamingCard?: boolean;
  disableControlCard?: boolean;
  requireMention?: boolean;
  triggerPrefixes?: string[];
  groupTriggerPrefixes?: string[];
  dmTriggerPrefixes?: string[];
  groupRequirePrefix?: boolean;
  dmRequirePrefix?: boolean;
  /** Plugin-mode opt-in for the local user-token poller. Platform mode follows
   * enableDm automatically; historical true/false values remain readable. */
  nativeP2pEnabled?: boolean;
  /** Managed monotonic activation generation; 0/missing is the legacy draft. */
  nativeP2pEpoch?: number;
  /** Independent group activation generation, advanced on both group edges. */
  nativeGroupEpoch?: number;
  /** Default ON for personal-substitute status reactions across all scenes; never enables polling by itself. */
  nativeP2pReactionReceipts?: boolean;
  nativeP2pReactionEmoji?: string;
  /** Done reaction emoji after confirmed final delivery. Omitted defaults to
   * `'DONE'`; explicit empty string `""` disables the done reaction. */
  nativeP2pDoneReactionEmoji?: string;
  keywords?: string[];
  trustedSenderOpenIds?: string[];
  ignoredSenderOpenIds?: string[];
  ignoreMentionsBetweenTargets?: boolean;
  activeHours?: PersonalSubstituteHours;
  dutyMode?: PersonalSubstituteDutyMode;
  ownerPresencePauseMinutes?: number;
  explicitPrefixBypassesPresencePause?: boolean;
  pauseCommand?: string;
  resumeCommand?: string;
  customPrompt?: string;
  ownerSendSignature?: string;
  readOnlyTools?: boolean;
  /** Fail-closed migration evidence from retired tiered access. It only requires
   * one bound human for owner exemption; it never enables an approval workflow. */
  legacyUniqueOwnerRequired?: boolean;
  /** Runtime-only projection; never accepted from or written to global config. */
  effectiveGuestToolPolicy?: import('./guest-tool-policy.js').GuestToolPolicy;
}

/** Default ON. Both the new explicit OFF and the legacy control-card OFF keep
 * every personal-substitute progress card disabled; there is only one UI toggle. */
export function personalSubstituteOwnerDmStreamingCardEnabled(
  config: Pick<PersonalSubstituteGlobalConfig, 'ownerDmStreamingCard' | 'disableControlCard'> | undefined,
): boolean {
  return config?.ownerDmStreamingCard !== false && config?.disableControlCard !== true;
}

/** Current fields plus retired keys that the raw-document writer must strip.
 * Normalization never reads the retired suffix; no legacy semantics remain. */
export const PERSONAL_SUBSTITUTE_CONFIG_KEYS = [
  'enabled', 'transport', 'inboundTransport', 'targetBotAppId', 'enableGroup', 'enableDm', 'chatScope', 'chats', 'alwaysOnChats', 'ownerBangChats',
  'excludedChats', 'allowExternal', 'targets', 'replyMode', 'dmReplyMode',
  'replyFormat', 'progressReminderSec', 'ownerDmStreamingCard', 'disableControlCard', 'requireMention',
  'triggerPrefixes', 'groupTriggerPrefixes', 'dmTriggerPrefixes', 'groupRequirePrefix', 'dmRequirePrefix',
  'nativeP2pEnabled', 'nativeP2pEpoch', 'nativeGroupEpoch', 'nativeP2pReactionReceipts', 'nativeP2pReactionEmoji', 'nativeP2pDoneReactionEmoji', 'keywords',
  'trustedSenderOpenIds', 'ignoredSenderOpenIds', 'ignoreMentionsBetweenTargets',
  'activeHours', 'dutyMode', 'ownerPresencePauseMinutes', 'explicitPrefixBypassesPresencePause',
  'pauseCommand', 'resumeCommand', 'customPrompt', 'ownerSendSignature', 'readOnlyTools', 'legacyUniqueOwnerRequired',
  // The retired tiered key is read above only to enforce read-only, then omitted.
  'tieredAccessEnabled',
  // Read-side normalization ignores these. Saving an unrelated setting removes
  // them instead of accidentally preserving them as unknown future fields.
  'dmScope', 'ownerCommandEnabled', 'ownerCommandChats', 'ownerCommandPrefixes',
  'topicGroups', 'topicActiveSessionTrigger',
] as const;

const RESERVED_COMMANDS = new Set([
  ...COMMANDS.flatMap(command => [command.name, ...(command.aliases ?? [])]),
  '/substitute',
].map(command => command.toLowerCase()));

function hasForbiddenControl(value: string): boolean {
  // Newlines and tabs are useful in an operator-authored prompt. Other C0/C1
  // controls and DEL are rejected so hidden terminal/control input cannot persist.
  return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value);
}

function normalizeStringList(raw: unknown, options: {
  openIds?: boolean;
  maxItemLength?: number;
  caseInsensitiveDedupe?: boolean;
} = {}): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const values: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') return undefined;
    const value = item.trim();
    if (!value || value.length > (options.maxItemLength ?? 256) || hasForbiddenControl(value)) return undefined;
    if (options.openIds && !value.startsWith('ou_')) return undefined;
    values.push(value);
  }
  return [...new Map(values.map(value => [
    options.caseInsensitiveDedupe ? value.toLowerCase() : value,
    value,
  ])).values()];
}

function normalizeToken(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (!value || value.length > PERSONAL_SUBSTITUTE_PREFIX_MAX || /[\s\p{Cc}\p{Cf}]/u.test(value)) return undefined;
  return value.toLowerCase();
}

function normalizeTargets(raw: unknown): SubstituteTarget[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const targets = normalizeSubstituteMode({ enabled: false, targets: raw })?.targets;
  // Strict writes call this too: dropping even one malformed entry would make a
  // partially different policy look successfully saved, so reject the whole list.
  if (!targets || targets.length !== raw.length) return undefined;
  return targets;
}

/** Project the machine-wide owner authority. Missing blocks are disabled; every
 * present malformed field/block throws so hot readers retain the last valid
 * snapshot and cold/strict readers cannot silently revive legacy owner sends.
 * Unknown and removed keys are not projected; the outer raw-document writer
 * decides whether to retain or strip them. */
export function normalizePersonalSubstituteConfig(
  raw: unknown,
  options: { strict?: boolean } = {},
): PersonalSubstituteGlobalConfig | undefined {
  const strict = options.strict === true;
  if (raw === undefined) return undefined;
  if (raw === null || !raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('invalid_personalSubstitute');
  }
  const input = raw as Record<string, unknown>;
  const out = {} as PersonalSubstituteGlobalConfig;
  const fail = (reason: string): undefined => {
    // A present-but-invalid authority block is never equivalent to absence:
    // global-config's hot reader retains its last valid snapshot, while a
    // cold/strict read refuses instead of reviving legacy multi-Bot owner sends.
    throw new Error(reason);
  };
  const read = <T>(key: string, value: T | undefined, assign: (value: T) => void): void => {
    if (!(key in input)) return;
    if (value === undefined) fail(`invalid_personalSubstitute_${key}`);
    else assign(value);
  };

  read('enabled', typeof input.enabled === 'boolean' ? input.enabled : undefined, value => { out.enabled = value; });
  read<'plugin' | 'platform'>('transport', input.transport === 'plugin' || input.transport === 'platform'
    ? input.transport : undefined, value => { out.transport = value; });
  read('inboundTransport', isPersonalSubstituteInboundTransport(input.inboundTransport)
    ? input.inboundTransport : undefined, value => { out.inboundTransport = value; });
  if (!('enabled' in input) && !strict) out.enabled = false;
  read('targetBotAppId', typeof input.targetBotAppId === 'string' && /^cli_[a-z0-9]+$/.test(input.targetBotAppId.trim())
    ? input.targetBotAppId.trim() : undefined, value => { out.targetBotAppId = value; });
  for (const key of [
    'enableGroup', 'enableDm', 'allowExternal',
    'ownerDmStreamingCard', 'disableControlCard', 'requireMention',
    'groupRequirePrefix', 'dmRequirePrefix', 'ignoreMentionsBetweenTargets',
    'explicitPrefixBypassesPresencePause', 'readOnlyTools', 'legacyUniqueOwnerRequired',
    'nativeP2pEnabled', 'nativeP2pReactionReceipts',
  ] as const) {
    read(key, typeof input[key] === 'boolean' ? input[key] as boolean : undefined, value => { out[key] = value; });
  }
  // Retired tiered access admitted writes after approval and required one bound
  // owner for exemption. Its safe two-mode migration is read-only plus generic
  // unique-owner evidence, which survives later saves without reviving the key.
  if ('tieredAccessEnabled' in input) {
    if (typeof input.tieredAccessEnabled !== 'boolean') fail('invalid_personalSubstitute_tieredAccessEnabled');
    if (input.tieredAccessEnabled === true) {
      out.readOnlyTools = true;
      out.legacyUniqueOwnerRequired = true;
    }
  }
  // Normalize input aliases at the boundary so every gate and plugin sees the same scope.
  const chatScope = input.chatScope === 'whitelist' ? 'allowlist' : input.chatScope;
  read<'all' | 'allowlist' | 'blocklist'>('chatScope', chatScope === 'all' || chatScope === 'allowlist' || chatScope === 'blocklist'
    ? chatScope : undefined, value => { out.chatScope = value; });
  read('progressReminderSec', validProgressReminderSec(input.progressReminderSec) ? input.progressReminderSec : undefined,
    value => { out.progressReminderSec = value; });
  read('replyFormat', isPersonalSubstituteReplyFormat(input.replyFormat) ? input.replyFormat : undefined,
    value => { out.replyFormat = value; });
  read('dmReplyMode', isPersonalSubstituteDmReplyMode(input.dmReplyMode) ? input.dmReplyMode : undefined,
    value => { out.dmReplyMode = value; });
  read<'thread' | 'quote'>('replyMode', input.replyMode === 'thread' || input.replyMode === 'quote' ? input.replyMode : undefined,
    value => { out.replyMode = value; });
  for (const key of ['chats', 'alwaysOnChats', 'ownerBangChats', 'excludedChats', 'keywords'] as const) {
    read(key, normalizeStringList(input[key], key === 'keywords' ? { caseInsensitiveDedupe: true } : {}),
      value => { out[key] = value; });
  }
  for (const key of ['trustedSenderOpenIds', 'ignoredSenderOpenIds'] as const) {
    read(key, normalizeStringList(input[key], { openIds: true }), value => { out[key] = value; });
  }
  read('targets', normalizeTargets(input.targets), value => { out.targets = value; });
  for (const key of ['triggerPrefixes', 'groupTriggerPrefixes', 'dmTriggerPrefixes'] as const) {
    read(key, normalizeStringList(input[key], { maxItemLength: PERSONAL_SUBSTITUTE_PREFIX_MAX }),
      value => {
        const normalized = value.map(normalizeToken);
        if (normalized.some(prefix => !prefix)) { fail(`invalid_personalSubstitute_${key}`); return; }
        out[key] = [...new Set(normalized as string[])];
      });
  }
  read('nativeP2pReactionEmoji', typeof input.nativeP2pReactionEmoji === 'string'
    && PERSONAL_SUBSTITUTE_REACTION_EMOJI_RE.test(input.nativeP2pReactionEmoji.trim())
    ? input.nativeP2pReactionEmoji.trim() : undefined,
  value => { out.nativeP2pReactionEmoji = value; });
  read('nativeP2pDoneReactionEmoji', typeof input.nativeP2pDoneReactionEmoji === 'string'
    && (input.nativeP2pDoneReactionEmoji.trim() === ''
      || PERSONAL_SUBSTITUTE_REACTION_EMOJI_RE.test(input.nativeP2pDoneReactionEmoji.trim()))
    ? input.nativeP2pDoneReactionEmoji.trim() : undefined,
  value => { out.nativeP2pDoneReactionEmoji = value; });
  for (const key of ['nativeP2pEpoch', 'nativeGroupEpoch'] as const) {
    read(key, typeof input[key] === 'number'
      && Number.isSafeInteger(input[key]) && (input[key] as number) >= 0
      ? input[key] as number : undefined, value => { out[key] = value; });
  }
  read('ownerPresencePauseMinutes', typeof input.ownerPresencePauseMinutes === 'number'
    && Number.isSafeInteger(input.ownerPresencePauseMinutes)
    && input.ownerPresencePauseMinutes >= 0
    && input.ownerPresencePauseMinutes <= PERSONAL_SUBSTITUTE_OWNER_PRESENCE_MAX_MINUTES
    ? input.ownerPresencePauseMinutes : undefined, value => { out.ownerPresencePauseMinutes = value; });

  read('activeHours', validPersonalSubstituteHours(input.activeHours) ? input.activeHours : undefined,
    ({ enabled, start, end, additional, weekendAllDay }) => {
      out.activeHours = { enabled, start, end,
        ...(weekendAllDay !== undefined ? { weekendAllDay } : {}),
        ...(additional?.length ? { additional: additional.map(({ start, end }) => ({ start, end })) } : {}) };
    });
  read('dutyMode', input.dutyMode && typeof input.dutyMode === 'object' && !Array.isArray(input.dutyMode)
    ? input.dutyMode as Record<string, unknown> : undefined, value => {
      if (typeof value.enabled !== 'boolean') { fail('invalid_personalSubstitute_dutyMode'); return; }
      const duty: PersonalSubstituteDutyMode = { enabled: value.enabled };
      if (value.until !== undefined) {
        if (typeof value.until !== 'number' || !Number.isSafeInteger(value.until) || value.until < 0) {
          fail('invalid_personalSubstitute_dutyMode');
          return;
        }
        duty.until = value.until;
      }
      for (const key of ['allowMentionWithoutPrefix', 'allowDmWithoutPrefix'] as const) {
        if (value[key] !== undefined && typeof value[key] !== 'boolean') {
          fail('invalid_personalSubstitute_dutyMode');
          return;
        }
        if (typeof value[key] === 'boolean') duty[key] = value[key];
      }
      out.dutyMode = duty;
    });

  for (const key of ['pauseCommand', 'resumeCommand'] as const) {
    // Blank is the explicit disabled state used by Dashboard and migration.
    // Omitting it from the projection also prevents an empty token from being
    // mistaken for a malformed configured command.
    if (input[key] === '') continue;
    read(key, normalizeToken(input[key]), value => { out[key] = value; });
  }
  read('customPrompt', typeof input.customPrompt === 'string'
    && input.customPrompt.length <= PERSONAL_SUBSTITUTE_PROMPT_MAX
    && !hasForbiddenControl(input.customPrompt)
    ? input.customPrompt.replace(/\r\n?/g, '\n').trim() : undefined,
  value => { if (value) out.customPrompt = value; });
  read('ownerSendSignature', typeof input.ownerSendSignature === 'string'
    && normalizeOwnerSendSignature(input.ownerSendSignature).length <= OWNER_SEND_SIGNATURE_MAX
    ? normalizeOwnerSendSignature(input.ownerSendSignature) : undefined,
  value => { out.ownerSendSignature = value; });

  // This is an authority invariant, not merely a Dashboard write rule: runtime
  // and cold/strict reads must never reinterpret an enabled targetless block as
  // "global mode absent" and revive legacy owner identities on other Bots.
  if (out.enabled && !out.targetBotAppId) throw new Error('personalSubstitute_target_required');
  if (strict) {
    validatePersonalSubstituteCommandConflicts(out);
    const error = unprefixedPluginError(out);
    if (error) throw new Error(error);
  }
  return out;
}

export function validatePersonalSubstituteCommandConflicts(config: PersonalSubstituteGlobalConfig): void {
  const prefixes = [...new Set([
    ...effectivePersonalSubstituteSceneTriggerPrefixes(config, 'group'),
    ...effectivePersonalSubstituteSceneTriggerPrefixes(config, 'p2p'),
  ])];
  const seen = new Set<string>();
  for (const prefix of prefixes) {
    const normalized = normalizeToken(prefix);
    if (!normalized || RESERVED_COMMANDS.has(normalized)) throw new Error('personalSubstitute_trigger_conflict');
    if (seen.has(normalized)) continue;
    seen.add(normalized);
  }
  for (const [field, command] of [['pauseCommand', config.pauseCommand], ['resumeCommand', config.resumeCommand]] as const) {
    if (command === undefined) continue;
    const normalized = normalizeToken(command);
    if (!normalized || RESERVED_COMMANDS.has(normalized) || seen.has(normalized)) {
      throw new Error(`personalSubstitute_${field}_conflict`);
    }
    seen.add(normalized);
  }
  if (config.pauseCommand && config.pauseCommand === config.resumeCommand) {
    throw new Error('personalSubstitute_pause_resume_conflict');
  }
  // An explicit empty prefix list is a supported "no trigger prefix" policy:
  // group mention / chat scope / pause gates still protect admission. The
  // group/dmRequirePrefix preferences stay stored so re-adding prefixes makes
  // them effective again without a second save in the advanced dialog.
}

/** Native P2P reads and writes with one app-scoped user token. Multiple or
 * partially identified owners are ambiguous and therefore fail closed. */
export function personalSubstituteNativeP2pOwner(
  config: Pick<PersonalSubstituteGlobalConfig, 'targets'> | undefined,
): SubstituteTarget | undefined {
  return personalSubstituteUniqueOwnerTarget(config?.targets ?? []);
}

function nextNativeEpoch(current: unknown, error: string): number {
  const previous = typeof current === 'number' && Number.isSafeInteger(current) && current >= 0 ? current : 0;
  // The settings writer evaluates its merge function once for validation and
  // again under the write lock. Equality is the only runtime check, so a
  // deterministic monotonic generation is sufficient.
  if (previous >= Number.MAX_SAFE_INTEGER) throw new Error(error);
  return previous + 1;
}

export function nextPersonalSubstituteNativeP2pEpoch(current: unknown): number {
  return nextNativeEpoch(current, 'personalSubstitute_native_p2p_epoch_exhausted');
}

export function nextPersonalSubstituteNativeGroupEpoch(current: unknown): number {
  return nextNativeEpoch(current, 'personalSubstitute_native_group_epoch_exhausted');
}

const PERSONAL_SUBSTITUTE_PREFIX_SEPARATOR = /[\s,，]+/u;

/** Validate the raw Dashboard text before canonicalization can discard an
 * invalid non-empty token and turn it into the explicit empty-list policy. */
export function validatePersonalSubstitutePrefixText(text: string): void {
  for (const token of text.split(PERSONAL_SUBSTITUTE_PREFIX_SEPARATOR)) {
    if (token && !normalizeToken(token)) throw new Error('personalSubstitute_trigger_conflict');
  }
}

/** Dashboard convenience: comma/whitespace separated text → canonical tokens. */
export function parsePersonalSubstitutePrefixText(text: string): string[] {
  return [...new Set(text.split(PERSONAL_SUBSTITUTE_PREFIX_SEPARATOR).map(normalizeToken).filter((value): value is string => !!value))];
}

export function ownerBangChatAllowed(config: PersonalSubstituteGlobalConfig, chatId: string): boolean {
  const chats = config.ownerBangChats;
  return config.enabled === true && config.transport === 'platform' && config.inboundTransport === undefined
    && config.enableGroup !== false && config.allowExternal !== true && config.readOnlyTools !== false
    && !config.ignoreMentionsBetweenTargets
    && chatId.startsWith('oc_') && !!chats?.length
    && (chats.includes(chatId) || (chats.length === 1 && chats[0] === 'all-internal'));
}
