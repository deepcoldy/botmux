import type { SubstituteTarget } from '../bot-registry.js';
import { COMMANDS } from './command-schema.js';
import { normalizeOwnerSendSignature, OWNER_SEND_SIGNATURE_MAX } from './owner-send-signature.js';
import { normalizeSubstituteMode } from '../services/substitute-mode-normalize.js';
import { isUsableOpenId } from '../utils/open-id.js';

export const PERSONAL_SUBSTITUTE_PROMPT_MAX = 4_000;
export const PERSONAL_SUBSTITUTE_PREFIX_MAX = 32;
export const PERSONAL_SUBSTITUTE_OWNER_PRESENCE_MAX_MINUTES = 1_440;
export const DEFAULT_OWNER_COMMAND_PREFIXES = ['!', '！', '!!', '！！'] as const;
export const DEFAULT_PERSONAL_SUBSTITUTE_TRIGGER_PREFIXES = ['/ai', '!ai'] as const;
export const DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE = '本条消息由AI回答';
export const DEFAULT_NATIVE_P2P_REACTION_EMOJI = 'Get';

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

export function personalSubstituteTransport(
  config: Pick<PersonalSubstituteGlobalConfig, 'transport'> | undefined,
): PersonalSubstituteTransport {
  return config?.transport ?? 'plugin';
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
  /** Owner-message transport. Missing is the legacy plugin bridge. */
  transport?: PersonalSubstituteTransport;
  targetBotAppId?: string;
  enableGroup?: boolean;
  enableDm?: boolean;
  chatScope?: 'all' | 'allowlist' | 'blocklist';
  chats?: string[];
  /** Exempts groups only from the daily time window, never from scope or mention checks. */
  alwaysOnChats?: string[];
  ownerCommandChats?: string[];
  ownerCommandEnabled?: boolean;
  ownerCommandPrefixes?: string[];
  excludedChats?: string[];
  allowExternal?: boolean;
  targets?: SubstituteTarget[];
  replyMode?: 'thread' | 'quote';
  topicGroups?: boolean;
  topicActiveSessionTrigger?: boolean;
  disableControlCard?: boolean;
  requireMention?: boolean;
  triggerPrefixes?: string[];
  groupTriggerPrefixes?: string[];
  dmTriggerPrefixes?: string[];
  groupRequirePrefix?: boolean;
  dmRequirePrefix?: boolean;
  /** Opt-in local user-token poller. Missing/false preserves legacy DM routing. */
  nativeP2pEnabled?: boolean;
  /** Managed monotonic activation generation; 0/missing is the legacy draft. */
  nativeP2pEpoch?: number;
  /** Default ON only while nativeP2pEnabled is true; never enables the poller. */
  nativeP2pReactionReceipts?: boolean;
  nativeP2pReactionEmoji?: string;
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
  /** Opt-in. The previous readOnlyTools preference stays dormant while active. */
  tieredAccessEnabled?: boolean;
}

export const PERSONAL_SUBSTITUTE_CONFIG_KEYS = [
  'enabled', 'transport', 'targetBotAppId', 'enableGroup', 'enableDm', 'chatScope', 'chats', 'alwaysOnChats',
  'ownerCommandChats', 'ownerCommandEnabled', 'ownerCommandPrefixes', 'excludedChats', 'allowExternal', 'targets', 'replyMode', 'topicGroups',
  'topicActiveSessionTrigger', 'disableControlCard', 'requireMention',
  'triggerPrefixes', 'groupTriggerPrefixes', 'dmTriggerPrefixes', 'groupRequirePrefix', 'dmRequirePrefix',
  'nativeP2pEnabled', 'nativeP2pEpoch', 'nativeP2pReactionReceipts', 'nativeP2pReactionEmoji', 'keywords',
  'trustedSenderOpenIds', 'ignoredSenderOpenIds', 'ignoreMentionsBetweenTargets',
  'activeHours', 'dutyMode', 'ownerPresencePauseMinutes', 'explicitPrefixBypassesPresencePause',
  'pauseCommand', 'resumeCommand', 'customPrompt', 'ownerSendSignature', 'readOnlyTools', 'tieredAccessEnabled',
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
  if (!value || value.length > PERSONAL_SUBSTITUTE_PREFIX_MAX || /\s/u.test(value) || hasForbiddenControl(value)) return undefined;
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
 * Unknown keys are handled by the outer raw-document writer and survive. */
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
  if (!('enabled' in input) && !strict) out.enabled = false;
  read('targetBotAppId', typeof input.targetBotAppId === 'string' && /^cli_[a-z0-9]+$/.test(input.targetBotAppId.trim())
    ? input.targetBotAppId.trim() : undefined, value => { out.targetBotAppId = value; });
  for (const key of [
    'enableGroup', 'enableDm', 'allowExternal', 'topicGroups',
    'topicActiveSessionTrigger', 'disableControlCard', 'requireMention',
    'groupRequirePrefix', 'dmRequirePrefix', 'ignoreMentionsBetweenTargets',
    'explicitPrefixBypassesPresencePause', 'readOnlyTools', 'tieredAccessEnabled', 'ownerCommandEnabled',
    'nativeP2pEnabled', 'nativeP2pReactionReceipts',
  ] as const) {
    read(key, typeof input[key] === 'boolean' ? input[key] as boolean : undefined, value => { out[key] = value; });
  }
  read<'all' | 'allowlist' | 'blocklist'>('chatScope', input.chatScope === 'all' || input.chatScope === 'allowlist' || input.chatScope === 'blocklist'
    ? input.chatScope : undefined, value => { out.chatScope = value; });
  read<'thread' | 'quote'>('replyMode', input.replyMode === 'thread' || input.replyMode === 'quote' ? input.replyMode : undefined,
    value => { out.replyMode = value; });
  for (const key of ['chats', 'alwaysOnChats', 'ownerCommandChats', 'excludedChats', 'keywords'] as const) {
    read(key, normalizeStringList(input[key], key === 'keywords' ? { caseInsensitiveDedupe: true } : {}),
      value => { out[key] = value; });
  }
  for (const key of ['trustedSenderOpenIds', 'ignoredSenderOpenIds'] as const) {
    read(key, normalizeStringList(input[key], { openIds: true }), value => { out[key] = value; });
  }
  read('ownerCommandPrefixes', normalizeStringList(input.ownerCommandPrefixes), value => {
    if (value.some(prefix => !/^[!！]{1,2}$/u.test(prefix))) fail('invalid_personalSubstitute_ownerCommandPrefixes');
    out.ownerCommandPrefixes = value;
  });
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
    && /^[A-Za-z0-9_]{1,128}$/.test(input.nativeP2pReactionEmoji.trim())
    ? input.nativeP2pReactionEmoji.trim() : undefined,
  value => { out.nativeP2pReactionEmoji = value; });
  read('nativeP2pEpoch', typeof input.nativeP2pEpoch === 'number'
    && Number.isSafeInteger(input.nativeP2pEpoch) && input.nativeP2pEpoch >= 0
    ? input.nativeP2pEpoch : undefined, value => { out.nativeP2pEpoch = value; });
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
  const humans = (config?.targets ?? []).filter(target => !target.appId);
  if (humans.length === 0 || humans.some(target => !isUsableOpenId(target.openId))) return undefined;
  const openIds = new Set(humans.map(target => target.openId));
  return openIds.size === 1 ? humans[0] : undefined;
}

export function nextPersonalSubstituteNativeP2pEpoch(current: unknown): number {
  const previous = typeof current === 'number' && Number.isSafeInteger(current) && current >= 0 ? current : 0;
  // The settings writer evaluates its merge function once for validation and
  // again under the write lock. A wall-clock value would make those candidates
  // differ after an async capability probe. Equality is the only runtime check,
  // so a deterministic monotonic generation is sufficient.
  if (previous >= Number.MAX_SAFE_INTEGER) throw new Error('personalSubstitute_native_p2p_epoch_exhausted');
  return previous + 1;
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
