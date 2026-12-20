import type React from 'react';
import { useEffect, useMemo, useState } from 'react';
import { FieldTitle, ToggleRow } from './dashboard-components.js';
import { useT } from './react-hooks.js';
import type { SubstituteTarget } from '../../bot-registry.js';
import {
  DEFAULT_PERSONAL_SUBSTITUTE_TRIGGER_PREFIXES,
  PERSONAL_SUBSTITUTE_OWNER_PRESENCE_MAX_MINUTES,
  PERSONAL_SUBSTITUTE_PREFIX_MAX,
  PERSONAL_SUBSTITUTE_PROMPT_MAX,
  parsePersonalSubstitutePrefixText,
  validatePersonalSubstituteCommandConflicts,
  type PersonalSubstituteGlobalConfig,
} from '../../core/personal-substitute-config.js';
import { OWNER_SEND_SIGNATURE_MAX } from '../../core/owner-send-signature.js';

export interface PersonalSubstituteBotOption {
  larkAppId: string;
  botName: string | null;
  cliId: string;
  online: boolean;
  legacyReplyAsOwner: boolean;
  readOnlySupported: boolean;
}

export type PersonalSubstituteSaveConfig = Omit<PersonalSubstituteGlobalConfig, 'targetBotAppId'> & {
  targetBotAppId: string | null;
};

export type PersonalSubstituteSettingsValue = Required<Omit<
  PersonalSubstituteGlobalConfig,
  'targetBotAppId' | 'dutyMode'
>> & {
  targetBotAppId: string | null;
  dutyMode: {
    enabled: boolean;
    until?: number;
    allowMentionWithoutPrefix: boolean;
    allowDmWithoutPrefix: boolean;
  };
  botOptions: PersonalSubstituteBotOption[];
  legacyOwnerBotAppIds: string[];
};

type BridgeStatus = {
  kind: 'idle' | 'checking' | 'ready' | 'unavailable';
  count: number;
};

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
    return [{
      larkAppId: source.larkAppId,
      botName: typeof source.botName === 'string' ? source.botName : null,
      cliId: typeof source.cliId === 'string' ? source.cliId : '',
      online: source.online === true,
      legacyReplyAsOwner: source.legacyReplyAsOwner === true,
      readOnlySupported: source.readOnlySupported === true,
    }];
  });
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
  return {
    enabled: source.enabled === true,
    targetBotAppId: typeof source.targetBotAppId === 'string' && source.targetBotAppId.trim()
      ? source.targetBotAppId.trim()
      : null,
    enableGroup: source.enableGroup !== false,
    enableDm: source.enableDm === true,
    chatScope: source.chatScope === 'allowlist' || source.chatScope === 'blocklist' ? source.chatScope : 'all',
    chats: stringList(source.chats),
    excludedChats: stringList(source.excludedChats),
    allowExternal: source.allowExternal === true,
    targets: parseTargets(source.targets),
    replyMode: source.replyMode === 'quote' ? 'quote' : 'thread',
    topicGroups: source.topicGroups !== false,
    topicActiveSessionTrigger: source.topicActiveSessionTrigger !== false,
    disableControlCard: source.disableControlCard === true,
    requireMention: source.requireMention !== false,
    triggerPrefixes: stringList(source.triggerPrefixes, [...DEFAULT_PERSONAL_SUBSTITUTE_TRIGGER_PREFIXES]),
    groupRequirePrefix: source.groupRequirePrefix !== false,
    dmRequirePrefix: source.dmRequirePrefix === true,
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
    ownerSendSignature: typeof source.ownerSendSignature === 'string' ? source.ownerSendSignature : '',
    readOnlyTools: source.readOnlyTools !== false,
    botOptions: parseBotOptions(source.botOptions),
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
export function personalSubstituteConfigForSave(
  value: PersonalSubstituteSettingsValue,
  ownerPresencePauseMinutes = value.ownerPresencePauseMinutes,
): PersonalSubstituteSaveConfig {
  return {
    enabled: value.enabled,
    targetBotAppId: value.targetBotAppId,
    enableGroup: value.enableGroup,
    enableDm: value.enableDm,
    chatScope: value.chatScope,
    chats: normalizedList(value.chats),
    excludedChats: normalizedList(value.excludedChats),
    allowExternal: value.allowExternal,
    targets: normalizedTargets(value.targets),
    replyMode: value.replyMode,
    topicGroups: value.topicGroups,
    topicActiveSessionTrigger: value.topicActiveSessionTrigger,
    disableControlCard: value.disableControlCard,
    requireMention: value.requireMention,
    triggerPrefixes: parsePersonalSubstitutePrefixText(value.triggerPrefixes.join('\n')),
    groupRequirePrefix: value.groupRequirePrefix,
    dmRequirePrefix: value.dmRequirePrefix,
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
    ownerSendSignature: value.ownerSendSignature,
    readOnlyTools: value.readOnlyTools,
  };
}

function targetIdField(target: SubstituteTarget): TargetIdField {
  return TARGET_ID_FIELDS.find(field => !!target[field]?.trim()) ?? 'openId';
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
  const targets = value.targets.flatMap(target => {
    const next = { ...target };
    delete next.openId;
    // union/user/email identities can be revalidated in the target app. A row
    // whose only authority was the old app's Open ID must not survive a switch.
    return TARGET_ID_FIELDS.some(field => !!next[field]?.trim()) ? [next] : [];
  });
  return {
    ...value,
    targetBotAppId,
    targets,
    trustedSenderOpenIds: [],
    ignoredSenderOpenIds: [],
  };
}

export function PersonalSubstituteSettingsEditor(props: {
  value: PersonalSubstituteSettingsValue;
  disabled: boolean;
  saving: boolean;
  onSave(config: PersonalSubstituteSaveConfig): Promise<void> | void;
  /** Applies the authoritative settings document returned by migration. */
  onMigrationComplete?(settings: unknown): void;
}) {
  const tr = useT();
  const [draft, setDraft] = useState<PersonalSubstituteSettingsValue>(props.value);
  const [presenceDraft, setPresenceDraft] = useState(String(props.value.ownerPresencePauseMinutes));
  const [bridge, setBridge] = useState<BridgeStatus>({ kind: 'idle', count: 0 });
  const [migration, setMigration] = useState<MigrationStatus>(null);
  const [migrationPolicyEdited, setMigrationPolicyEdited] = useState(false);

  useEffect(() => {
    setDraft(props.value);
    setPresenceDraft(String(props.value.ownerPresencePauseMinutes));
    setMigrationPolicyEdited(false);
  }, [props.value]);

  useEffect(() => {
    const targetBotAppId = draft.targetBotAppId;
    if (!targetBotAppId) {
      setBridge({ kind: 'idle', count: 0 });
      return;
    }
    const controller = new AbortController();
    setBridge({ kind: 'checking', count: 0 });
    void (async () => {
      try {
        const query = new URLSearchParams({ platform: 'lark', appId: targetBotAppId });
        const response = await fetch(`/api/im-user-bridge/status?${query}`, { cache: 'no-store', signal: controller.signal });
        const body = await response.json().catch(() => null) as {
          bridges?: Array<{ ready?: boolean; authenticated?: boolean; capabilities?: string[] }>;
        } | null;
        if (controller.signal.aborted) return;
        const count = response.ok && body ? (body.bridges ?? []).filter(item =>
          item.ready === true && item.authenticated === true && item.capabilities?.includes('send') === true,
        ).length : 0;
        setBridge({ kind: count > 0 ? 'ready' : 'unavailable', count });
      } catch {
        if (!controller.signal.aborted) setBridge({ kind: 'unavailable', count: 0 });
      }
    })();
    return () => controller.abort();
  }, [draft.targetBotAppId]);

  const patch = (value: Partial<PersonalSubstituteSettingsValue>) => {
    setMigrationPolicyEdited(true);
    setDraft(current => ({ ...current, ...value }));
  };
  const patchDuty = (value: Partial<PersonalSubstituteSettingsValue['dutyMode']>) => {
    setMigrationPolicyEdited(true);
    setDraft(current => ({ ...current, dutyMode: { ...current.dutyMode, ...value } }));
  };
  const controlsDisabled = props.disabled || props.saving || migration?.kind === 'pending';
  const parsedPresence = /^\d+$/u.test(presenceDraft.trim()) ? Number(presenceDraft.trim()) : Number.NaN;
  const presenceValid = Number.isSafeInteger(parsedPresence)
    && parsedPresence >= 0 && parsedPresence <= PERSONAL_SUBSTITUTE_OWNER_PRESENCE_MAX_MINUTES;
  const candidate = personalSubstituteConfigForSave(draft, presenceValid ? parsedPresence : Number.NaN);
  const savedConfig = personalSubstituteConfigForSave(props.value);
  const dirty = JSON.stringify(candidate) !== JSON.stringify(savedConfig);
  // Target selection and its automatic app-scoped identity cleanup are not a
  // policy edit. Only an explicit form edit supplies a full migration candidate.
  const migrationConfigDirty = JSON.stringify({ ...candidate, targetBotAppId: null })
    !== JSON.stringify({ ...savedConfig, targetBotAppId: null });
  const openIdsValid = (['trustedSenderOpenIds', 'ignoredSenderOpenIds'] as const).every(field =>
    normalizedList(draft[field]).every(value => value.startsWith('ou_')));
  let commandError: string | null = null;
  try {
    validatePersonalSubstituteCommandConflicts({
      enabled: candidate.enabled,
      triggerPrefixes: candidate.triggerPrefixes,
      groupRequirePrefix: candidate.groupRequirePrefix,
      dmRequirePrefix: candidate.dmRequirePrefix,
      pauseCommand: candidate.pauseCommand || undefined,
      resumeCommand: candidate.resumeCommand || undefined,
    });
  } catch (error) {
    commandError = error instanceof Error ? error.message : String(error);
  }
  const selectedBot = draft.botOptions.find(bot => bot.larkAppId === draft.targetBotAppId);
  const hasMatchableTarget = normalizedTargets(draft.targets)
    .some(target => !!(target.openId || target.userId || target.unionId));
  const validation = !presenceValid
    ? 'presence'
    : !openIdsValid
      ? 'openIds'
      : candidate.enabled && !candidate.targetBotAppId
        ? 'target'
        : candidate.enabled && !hasMatchableTarget
          ? 'targets'
          : candidate.enabled && candidate.readOnlyTools !== false && selectedBot?.readOnlySupported === false
            ? 'readOnly'
            : commandError
              ? 'commands'
              : null;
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
      });
    }
    return options;
  }, [draft.botOptions, draft.targetBotAppId]);

  const listField = (
    field: 'chats' | 'excludedChats' | 'triggerPrefixes' | 'keywords' | 'trustedSenderOpenIds' | 'ignoredSenderOpenIds',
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
        onChange={event => patch({ [field]: [event.currentTarget.value] })}
      />
    </label>
  );

  const updateTarget = (index: number, update: (target: SubstituteTarget) => SubstituteTarget) => {
    setMigrationPolicyEdited(true);
    setDraft(current => ({
      ...current,
      targets: current.targets.map((target, targetIndex) => targetIndex === index ? update(target) : target),
    }));
  };

  async function migrateLegacy(): Promise<void> {
    const targetBotAppId = draft.targetBotAppId;
    if (!targetBotAppId || controlsDisabled || validation !== null || !props.onMigrationComplete) return;
    setMigration({ kind: 'pending' });
    try {
      const response = await fetch('/api/settings/personal-substitute/migrate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          targetBotAppId,
          ...(migrationPolicyEdited && migrationConfigDirty ? { config: candidate } : {}),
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

  return (
    <div
      className="settings-personal-substitute"
      data-testid="personal-substitute-settings"
      aria-busy={props.saving || migration?.kind === 'pending'}
    >
      <p className="settings-help">{tr('settings.personalSubstituteIntro')}</p>
      <ToggleRow
        title={tr('settings.personalSubstituteEnabled')}
        help={tr('settings.personalSubstituteEnabledHelp')}
        checked={draft.enabled}
        disabled={controlsDisabled}
        dataAction="toggle-personal-substitute"
        onChange={enabled => patch({ enabled })}
      />

      <div className="personal-substitute-policy-grid">
        <fieldset className="personal-substitute-group personal-substitute-group-target" data-group="target">
          <legend>{tr('settings.personalSubstituteTargetGroup')}</legend>
          <p className="settings-help">{tr('settings.personalSubstituteTargetGroupHelp')}</p>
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
                const targetBotAppId = event.currentTarget.value || null;
                setDraft(current => retargetPersonalSubstituteSettings(current, targetBotAppId));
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
              <span>{selectedBot.readOnlySupported ? tr('settings.personalSubstituteReadOnlySupported') : tr('settings.personalSubstituteReadOnlyUnsupported')}</span>
              {selectedBot.legacyReplyAsOwner ? <span>{tr('settings.personalSubstituteLegacyShort')}</span> : null}
            </div>
          ) : null}
          {draft.targetBotAppId ? (
            <div
              className={`personal-substitute-bridge-status is-${bridge.kind}`}
              data-testid="personal-substitute-bridge"
              data-bridge-state={bridge.kind}
              data-bridge-count={bridge.count}
              role="status"
            >
              <span aria-hidden="true" />
              <p>
                {bridge.kind === 'checking'
                  ? tr('settings.personalSubstituteBridgeChecking')
                  : bridge.kind === 'ready'
                    ? tr('settings.personalSubstituteBridgeReady', { count: bridge.count })
                    : tr('settings.personalSubstituteBridgeUnavailable')}
              </p>
            </div>
          ) : (
            <p className="settings-help">{tr('settings.personalSubstituteTargetIdleHelp')}</p>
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
                disabled={controlsDisabled || !draft.targetBotAppId || validation !== null || !props.onMigrationComplete}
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
                  disabled={controlsDisabled || !draft.targetBotAppId || validation !== null || !props.onMigrationComplete}
                  onClick={() => void migrateLegacy()}
                >
                  {tr('settings.personalSubstituteMigrate')}
                </button>
              ) : null}
            </div>
          ) : null}
        </fieldset>

        <fieldset className="personal-substitute-group personal-substitute-group-scopes" data-group="scopes">
          <legend>{tr('settings.personalSubstituteScopesGroup')}</legend>
          <p className="settings-help">{tr('settings.personalSubstituteScopesGroupHelp')}</p>
          <div className="personal-substitute-toggle-grid">
            <ToggleRow title={tr('settings.personalSubstituteEnableGroup')} checked={draft.enableGroup} disabled={controlsDisabled} dataAction="personal-substitute-enable-group" onChange={enableGroup => patch({ enableGroup })} />
            <ToggleRow title={tr('settings.personalSubstituteEnableDm')} checked={draft.enableDm} disabled={controlsDisabled} dataAction="personal-substitute-enable-dm" onChange={enableDm => patch({ enableDm })} />
            <ToggleRow title={tr('settings.personalSubstituteAllowExternal')} help={tr('settings.personalSubstituteAllowExternalHelp')} checked={draft.allowExternal} disabled={controlsDisabled} dataAction="personal-substitute-allow-external" onChange={allowExternal => patch({ allowExternal })} />
            <ToggleRow title={tr('settings.personalSubstituteTopicGroups')} checked={draft.topicGroups} disabled={controlsDisabled} dataAction="personal-substitute-topic-groups" onChange={topicGroups => patch({ topicGroups })} />
            <ToggleRow title={tr('settings.personalSubstituteTopicActive')} checked={draft.topicActiveSessionTrigger} disabled={controlsDisabled || !draft.topicGroups} dataAction="personal-substitute-topic-active" onChange={topicActiveSessionTrigger => patch({ topicActiveSessionTrigger })} />
            <ToggleRow title={tr('settings.personalSubstituteDisableControlCard')} checked={draft.disableControlCard} disabled={controlsDisabled} dataAction="personal-substitute-disable-control-card" onChange={disableControlCard => patch({ disableControlCard })} />
          </div>
          <div className="personal-substitute-two-column">
            <div className="settings-field-row">
              <FieldTitle>{tr('settings.personalSubstituteChatScope')}</FieldTitle>
              <select aria-label={tr('settings.personalSubstituteChatScope')} data-testid="personal-substitute-chat-scope" value={draft.chatScope} disabled={controlsDisabled} onChange={event => patch({ chatScope: event.currentTarget.value as PersonalSubstituteSettingsValue['chatScope'] })}>
                <option value="all">{tr('settings.personalSubstituteChatScopeAll')}</option>
                <option value="allowlist">{tr('settings.personalSubstituteChatScopeAllowlist')}</option>
                <option value="blocklist">{tr('settings.personalSubstituteChatScopeBlocklist')}</option>
              </select>
            </div>
            <div className="settings-field-row">
              <FieldTitle>{tr('settings.personalSubstituteReplyMode')}</FieldTitle>
              <select aria-label={tr('settings.personalSubstituteReplyMode')} data-testid="personal-substitute-reply-mode" value={draft.replyMode} disabled={controlsDisabled} onChange={event => patch({ replyMode: event.currentTarget.value as 'thread' | 'quote' })}>
                <option value="thread">{tr('settings.personalSubstituteReplyModeThread')}</option>
                <option value="quote">{tr('settings.personalSubstituteReplyModeQuote')}</option>
              </select>
            </div>
            {listField('chats', tr('settings.personalSubstituteChats'), tr('settings.personalSubstituteChatsHelp'), 'oc_xxx\noc_yyy')}
            {listField('excludedChats', tr('settings.personalSubstituteExcludedChats'), tr('settings.personalSubstituteExcludedChatsHelp'), 'oc_xxx\noc_yyy')}
          </div>

          <div className="personal-substitute-targets">
            <FieldTitle help={tr('settings.personalSubstituteTargetsHelp')}>{tr('settings.personalSubstituteTargets')}</FieldTitle>
            <p className="settings-help">{tr('settings.personalSubstituteTargetsRuntimeHelp')}</p>
            {draft.targets.map((target, index) => {
              const idField = targetIdField(target);
              return (
                <div className="personal-substitute-target-row" data-testid={`personal-substitute-target-row-${index}`} key={`${index}-${idField}`}>
                  <select
                    aria-label={`${tr('settings.personalSubstituteTargetIdType')} ${index + 1}`}
                    data-input={`personalSubstitute.targets.${index}.type`}
                    value={idField}
                    disabled={controlsDisabled}
                    onChange={event => {
                      const nextField = event.currentTarget.value as TargetIdField;
                      updateTarget(index, current => {
                        const next: SubstituteTarget = { name: current.name, avatarUrl: current.avatarUrl };
                        next[nextField] = current[nextField] ?? '';
                        return next;
                      });
                    }}
                  >
                    {TARGET_ID_FIELDS.map(field => <option key={field} value={field}>{tr(`settings.personalSubstituteTargetType.${field}`)}</option>)}
                  </select>
                  <input
                    type="text"
                    aria-label={`${tr('settings.personalSubstituteTargetIdValue')} ${index + 1}`}
                    data-input={`personalSubstitute.targets.${index}.id`}
                    value={target[idField] ?? ''}
                    disabled={controlsDisabled}
                    onChange={event => updateTarget(index, current => ({ ...current, [idField]: event.currentTarget.value }))}
                  />
                  <input
                    type="text"
                    aria-label={`${tr('settings.personalSubstituteTargetName')} ${index + 1}`}
                    data-input={`personalSubstitute.targets.${index}.name`}
                    placeholder={tr('settings.personalSubstituteTargetNamePlaceholder')}
                    value={target.name ?? ''}
                    disabled={controlsDisabled}
                    onChange={event => updateTarget(index, current => ({ ...current, name: event.currentTarget.value }))}
                  />
                  <button type="button" className="icon-button" data-action="personal-substitute-target-remove" aria-label={`${tr('settings.personalSubstituteTargetRemove')} ${index + 1}`} disabled={controlsDisabled} onClick={() => patch({ targets: draft.targets.filter((_, targetIndex) => targetIndex !== index) })}>
                    <span aria-hidden="true">×</span>
                  </button>
                </div>
              );
            })}
            <button type="button" className="secondary" data-action="personal-substitute-target-add" disabled={controlsDisabled} onClick={() => patch({ targets: [...draft.targets, { openId: '' }] })}>
              {tr('settings.personalSubstituteTargetAdd')}
            </button>
          </div>

          <div className="personal-substitute-two-column">
            {listField('trustedSenderOpenIds', tr('settings.personalSubstituteTrustedSenders'), tr('settings.personalSubstituteTrustedSendersHelp'), 'ou_xxx')}
            {listField('ignoredSenderOpenIds', tr('settings.personalSubstituteIgnoredSenders'), tr('settings.personalSubstituteIgnoredSendersHelp'), 'ou_xxx')}
          </div>
          <ToggleRow title={tr('settings.personalSubstituteIgnoreMutual')} help={tr('settings.personalSubstituteIgnoreMutualHelp')} checked={draft.ignoreMentionsBetweenTargets} disabled={controlsDisabled} dataAction="personal-substitute-ignore-mutual" onChange={ignoreMentionsBetweenTargets => patch({ ignoreMentionsBetweenTargets })} />
        </fieldset>

        <fieldset className="personal-substitute-group" data-group="triggers">
          <legend>{tr('settings.personalSubstituteTriggersGroup')}</legend>
          <p className="settings-help">{tr('settings.personalSubstituteTriggersGroupHelp')}</p>
          <ToggleRow title={tr('settings.personalSubstituteRequireMention')} checked={draft.requireMention} disabled={controlsDisabled} dataAction="personal-substitute-require-mention" onChange={requireMention => patch({ requireMention })} />
          <ToggleRow title={tr('settings.personalSubstituteGroupPrefix')} checked={draft.groupRequirePrefix} disabled={controlsDisabled} dataAction="personal-substitute-group-prefix" onChange={groupRequirePrefix => patch({ groupRequirePrefix })} />
          <ToggleRow title={tr('settings.personalSubstituteDmPrefix')} checked={draft.dmRequirePrefix} disabled={controlsDisabled} dataAction="personal-substitute-dm-prefix" onChange={dmRequirePrefix => patch({ dmRequirePrefix })} />
          {listField('triggerPrefixes', tr('settings.personalSubstituteTriggerPrefixes'), tr('settings.personalSubstituteTriggerPrefixesHelp'), '/ai\n!ai')}
          {listField('keywords', tr('settings.personalSubstituteKeywords'), tr('settings.personalSubstituteKeywordsHelp'))}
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
                setMigrationPolicyEdited(true);
                setPresenceDraft(event.currentTarget.value);
              }}
            />
          </label>
          <ToggleRow title={tr('settings.personalSubstitutePresencePrefixBypass')} checked={draft.explicitPrefixBypassesPresencePause} disabled={controlsDisabled} dataAction="personal-substitute-presence-prefix-bypass" onChange={explicitPrefixBypassesPresencePause => patch({ explicitPrefixBypassesPresencePause })} />
          <div className="personal-substitute-two-column">
            <label className="personal-substitute-field">
              <FieldTitle help={tr('settings.personalSubstitutePauseCommandHelp')}>{tr('settings.personalSubstitutePauseCommand')}</FieldTitle>
              <input type="text" maxLength={PERSONAL_SUBSTITUTE_PREFIX_MAX} data-testid="personal-substitute-pause-command" aria-label={tr('settings.personalSubstitutePauseCommand')} value={draft.pauseCommand} disabled={controlsDisabled} onChange={event => patch({ pauseCommand: event.currentTarget.value })} />
            </label>
            <label className="personal-substitute-field">
              <FieldTitle help={tr('settings.personalSubstituteResumeCommandHelp')}>{tr('settings.personalSubstituteResumeCommand')}</FieldTitle>
              <input type="text" maxLength={PERSONAL_SUBSTITUTE_PREFIX_MAX} data-testid="personal-substitute-resume-command" aria-label={tr('settings.personalSubstituteResumeCommand')} value={draft.resumeCommand} disabled={controlsDisabled} onChange={event => patch({ resumeCommand: event.currentTarget.value })} />
            </label>
          </div>
        </fieldset>

        <fieldset className="personal-substitute-group personal-substitute-group-safety" data-group="safety">
          <legend>{tr('settings.personalSubstituteSafetyGroup')}</legend>
          <p className="settings-help">{tr('settings.personalSubstituteSafetyGroupHelp')}</p>
          <label className="personal-substitute-field">
            <FieldTitle help={tr('settings.personalSubstituteCustomPromptHelp')}>{tr('settings.personalSubstituteCustomPrompt')}</FieldTitle>
            <textarea rows={5} maxLength={PERSONAL_SUBSTITUTE_PROMPT_MAX} data-testid="personal-substitute-custom-prompt" aria-label={tr('settings.personalSubstituteCustomPrompt')} value={draft.customPrompt} disabled={controlsDisabled} onChange={event => patch({ customPrompt: event.currentTarget.value })} />
          </label>
          <label className="personal-substitute-field">
            <FieldTitle help={tr('settings.personalSubstituteSignatureHelp')}>{tr('settings.personalSubstituteSignature')}</FieldTitle>
            <textarea rows={2} maxLength={OWNER_SEND_SIGNATURE_MAX} data-testid="personal-substitute-signature" aria-label={tr('settings.personalSubstituteSignature')} value={draft.ownerSendSignature} disabled={controlsDisabled} onChange={event => patch({ ownerSendSignature: event.currentTarget.value })} />
          </label>
          <ToggleRow title={tr('settings.personalSubstituteReadOnlyTools')} help={tr('settings.personalSubstituteReadOnlyToolsHelp')} checked={draft.readOnlyTools} disabled={controlsDisabled} dataAction="personal-substitute-read-only" onChange={readOnlyTools => patch({ readOnlyTools })} />
          {draft.readOnlyTools ? <p className="settings-help">{tr('settings.personalSubstituteExternalReadOnlyHelp')}</p> : null}
          {draft.readOnlyTools && selectedBot && !selectedBot.readOnlySupported ? (
            <p className="hint-warn-inline" data-testid="personal-substitute-read-only-warning">{tr('settings.personalSubstituteReadOnlyTargetWarning')}</p>
          ) : null}
        </fieldset>
      </div>

      <div className="personal-substitute-validation" data-testid="personal-substitute-validation" data-validation={validation ?? 'valid'} aria-live="polite">
        {validation === 'presence' ? <p className="hint-warn-inline">{tr('settings.personalSubstitutePresenceInvalid', { max: PERSONAL_SUBSTITUTE_OWNER_PRESENCE_MAX_MINUTES })}</p> : null}
        {validation === 'openIds' ? <p className="hint-warn-inline">{tr('settings.personalSubstituteOpenIdsInvalid')}</p> : null}
        {validation === 'target' ? <p className="hint-warn-inline">{tr('settings.personalSubstituteTargetRequired')}</p> : null}
        {validation === 'targets' ? <p className="hint-warn-inline">{tr('settings.personalSubstituteTargetsRequired')}</p> : null}
        {validation === 'commands' ? <p className="hint-warn-inline">{tr('settings.personalSubstituteCommandsInvalid', { detail: commandError ?? '' })}</p> : null}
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
            setDraft(props.value);
            setPresenceDraft(String(props.value.ownerPresencePauseMinutes));
            setMigrationPolicyEdited(false);
          }}>
            {tr('settings.personalSubstituteReset')}
          </button>
        ) : null}
        <button
          type="button"
          className="primary"
          data-action="save-personal-substitute"
          data-testid="personal-substitute-save"
          data-save-state={props.saving ? 'saving' : dirty ? 'dirty' : 'saved'}
          disabled={controlsDisabled || !dirty || validation !== null}
          onClick={() => { if (!controlsDisabled && dirty && validation === null) void props.onSave(candidate); }}
        >
          {props.saving ? tr('settings.personalSubstituteSaving') : tr('settings.personalSubstituteSave')}
        </button>
      </div>
    </div>
  );
}
