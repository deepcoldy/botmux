import type React from 'react';
import { useEffect, useState } from 'react';
import { DropdownMenu, FieldTitle, dropdownLabel, type DropdownOption } from './dashboard-components.js';
import { useT } from './react-hooks.js';
import {
  normalizeExecutionConcurrencyConfig,
  resolveExecutionConcurrencyPolicy,
  type ExecutionConcurrencyConfig,
  type ExecutionQueueStrategy,
  type ExecutionCapacityLimit,
} from '../../core/execution-capacity-policy.js';

type EnabledChoice = '' | 'on' | 'off';
type QueueStrategyChoice = '' | ExecutionQueueStrategy;

export interface ExecutionConcurrencyDraft {
  enabled: EnabledChoice;
  defaultPerInitiator: string;
  totalPerBot: string;
  perInitiator: string;
  maxQueuedSessions: string;
  maxWaitMs: string;
  maxInputsPerSession: string;
  maxInputBytes: string;
  exemptScheduledPerCreator: EnabledChoice;
  queueStrategy: QueueStrategyChoice;
  warmContinuationWindowMs: string;
  releaseOnDeliveredFinal: EnabledChoice;
  postTerminalIdleGraceMs: string;
  postTerminalStaleMs: string;
  idleUnsettledStaleMs: string;
  reservedStaleMs: string;
  usageLimitReleaseMs: string;
  reconciliationStaleMs: string;
  executionStaleMs: string;
  staleExecutionRelease: EnabledChoice;
  maxColdStartsPerDrain: string;
  coldStartSpacingMs: string;
}

const displayLimit = (value: ExecutionCapacityLimit | undefined): string =>
  value === undefined ? '' : value === null ? 'unlimited' : String(value);
const displayNumber = (value: number | undefined): string => value === undefined ? '' : String(value);
// Preserve explicit false at global scope instead of collapsing it into the
// built-in default; blank remains inheritance/default.
const explicitChoice = (value: boolean | undefined): EnabledChoice =>
  value === true ? 'on' : value === false ? 'off' : '';

/** Convert one persisted layer to form fields. Bot blanks retain inheritance;
 * global blanks use the built-in defaults. Every supported field is represented
 * so loading and saving the form cannot silently discard newer JSON settings. */
export function executionConcurrencyDraftFromConfig(value: ExecutionConcurrencyConfig | null | undefined,
  _scope: 'global' | 'bot'): ExecutionConcurrencyDraft {
  return {
    enabled: explicitChoice(value?.enabled),
    defaultPerInitiator: displayLimit(value?.defaultPerInitiator),
    totalPerBot: displayLimit(value?.totalPerBot),
    perInitiator: Object.entries(value?.perInitiator ?? {}).map(([id, limit]) => `${id}=${displayLimit(limit)}`).join('\n'),
    maxQueuedSessions: displayNumber(value?.maxQueuedSessions),
    maxWaitMs: displayNumber(value?.maxWaitMs),
    maxInputsPerSession: displayNumber(value?.maxInputsPerSession),
    maxInputBytes: displayNumber(value?.maxInputBytes),
    exemptScheduledPerCreator: explicitChoice(value?.exemptScheduledPerCreator),
    queueStrategy: value?.queueStrategy ?? '',
    warmContinuationWindowMs: displayLimit(value?.warmContinuationWindowMs),
    releaseOnDeliveredFinal: explicitChoice(value?.releaseOnDeliveredFinal),
    postTerminalIdleGraceMs: displayNumber(value?.postTerminalIdleGraceMs),
    postTerminalStaleMs: displayLimit(value?.postTerminalStaleMs),
    idleUnsettledStaleMs: displayLimit(value?.idleUnsettledStaleMs),
    reservedStaleMs: displayLimit(value?.reservedStaleMs),
    usageLimitReleaseMs: displayLimit(value?.usageLimitReleaseMs),
    reconciliationStaleMs: displayLimit(value?.reconciliationStaleMs),
    executionStaleMs: displayLimit(value?.executionStaleMs),
    staleExecutionRelease: explicitChoice(value?.staleExecutionRelease),
    maxColdStartsPerDrain: displayLimit(value?.maxColdStartsPerDrain),
    coldStartSpacingMs: displayNumber(value?.coldStartSpacingMs),
  };
}

function draftLimit(raw: string): ExecutionCapacityLimit | undefined {
  const value = raw.trim();
  if (!value) return undefined;
  return value === 'unlimited' ? value : Number(value);
}

/** Parse the complete form, then delegate range/type checks to the same
 * normalizer used by config.json and bots.json. No raw JSON is exposed in the UI. */
export function executionConcurrencyConfigFromDraft(draft: ExecutionConcurrencyDraft): ExecutionConcurrencyConfig | null {
  const raw: Record<string, unknown> = {};
  if (draft.enabled) raw.enabled = draft.enabled === 'on';
  for (const key of ['exemptScheduledPerCreator', 'releaseOnDeliveredFinal', 'staleExecutionRelease'] as const) {
    if (draft[key]) raw[key] = draft[key] === 'on';
  }
  for (const key of [
    'defaultPerInitiator', 'totalPerBot', 'postTerminalStaleMs', 'idleUnsettledStaleMs',
    'reservedStaleMs', 'usageLimitReleaseMs', 'reconciliationStaleMs', 'executionStaleMs',
    'maxColdStartsPerDrain', 'warmContinuationWindowMs',
  ] as const) {
    const value = draftLimit(draft[key]);
    if (value !== undefined) raw[key] = value;
  }
  for (const key of [
    'maxQueuedSessions', 'maxWaitMs', 'maxInputsPerSession', 'maxInputBytes',
    'postTerminalIdleGraceMs', 'coldStartSpacingMs',
  ] as const) {
    if (draft[key].trim()) raw[key] = Number(draft[key].trim());
  }
  if (draft.queueStrategy) raw.queueStrategy = draft.queueStrategy;
  if (draft.perInitiator.trim()) {
    const entries: Record<string, ExecutionCapacityLimit> = Object.create(null);
    for (const line of draft.perInitiator.split('\n').map(value => value.trim()).filter(Boolean)) {
      const separator = line.indexOf('=');
      if (separator <= 0) throw new Error('executionConcurrency.perInitiator expects one ID=limit per line');
      const id = line.slice(0, separator).trim();
      const value = draftLimit(line.slice(separator + 1));
      if (!id || value === undefined) throw new Error('executionConcurrency.perInitiator expects one ID=limit per line');
      if (Object.hasOwn(entries, id)) throw new Error(`duplicate executionConcurrency.perInitiator identity: ${id}`);
      entries[id] = value;
    }
    raw.perInitiator = entries;
  }
  const normalized = normalizeExecutionConcurrencyConfig(raw);
  return normalized && Object.keys(normalized).length > 0 ? normalized : null;
}

export function ExecutionConcurrencyEditor(props: {
  scope: 'global' | 'bot';
  value: ExecutionConcurrencyConfig | null | undefined;
  /** Bot scope only: the global layer inherited by blank fields. */
  globalValue?: ExecutionConcurrencyConfig | null;
  disabled?: boolean;
  onSave(next: ExecutionConcurrencyConfig | null): Promise<void> | void;
}): React.JSX.Element {
  const tr = useT();
  const [draft, setDraft] = useState<ExecutionConcurrencyDraft>(() => executionConcurrencyDraftFromConfig(props.value, props.scope));
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setDraft(executionConcurrencyDraftFromConfig(props.value, props.scope));
    setError(null);
  }, [props.value, props.scope]);

  const enabledOptions: DropdownOption<EnabledChoice>[] = props.scope === 'bot'
    ? [{ value: '', label: tr('executionConcurrency.inherit') },
      { value: 'on', label: tr('executionConcurrency.on') }, { value: 'off', label: tr('executionConcurrency.off') }]
    : [{ value: '', label: tr('executionConcurrency.defaultOff') }, { value: 'on', label: tr('executionConcurrency.on') },
      { value: 'off', label: tr('executionConcurrency.off') }];
  const booleanOptions = (defaultValue: boolean): DropdownOption<EnabledChoice>[] => props.scope === 'bot'
    ? [{ value: '', label: tr('executionConcurrency.inherit') },
      { value: 'on', label: tr('executionConcurrency.on') }, { value: 'off', label: tr('executionConcurrency.off') }]
    : [{ value: '', label: tr(defaultValue ? 'executionConcurrency.defaultOn' : 'executionConcurrency.defaultOff') },
      { value: 'on', label: tr('executionConcurrency.on') }, { value: 'off', label: tr('executionConcurrency.off') }];
  const queueOptions: DropdownOption<QueueStrategyChoice>[] = [
    { value: '', label: tr(props.scope === 'bot' ? 'executionConcurrency.inherit' : 'executionConcurrency.queueStrategy.default') },
    { value: 'fair_round_robin', label: tr('executionConcurrency.queueStrategy.fair_round_robin') },
    { value: 'continuous_delivery', label: tr('executionConcurrency.queueStrategy.continuous_delivery') },
    { value: 'fifo', label: tr('executionConcurrency.queueStrategy.fifo') },
  ];
  const set = (patch: Partial<ExecutionConcurrencyDraft>) => setDraft(current => ({ ...current, ...patch }));

  let preview: ExecutionConcurrencyConfig | null = null;
  let previewError: string | null = null;
  try { preview = executionConcurrencyConfigFromDraft(draft); } catch (cause) { previewError = cause instanceof Error ? cause.message : String(cause); }
  const effective = props.scope === 'bot'
    ? resolveExecutionConcurrencyPolicy(props.globalValue ?? undefined, preview ?? undefined)
    : resolveExecutionConcurrencyPolicy(preview ?? undefined, undefined);
  const limitText = (value: number) => Number.isFinite(value) ? String(value) : tr('executionConcurrency.unlimited');
  const inheritedOr = (fallback: string) => props.scope === 'bot' ? tr('executionConcurrency.inherit') : fallback;


  return (
    <div className="execution-concurrency-editor" data-execution-concurrency-scope={props.scope}>
      <div className="settings-field-row">
        <FieldTitle help={tr('executionConcurrency.enabledHelp')}>{tr('executionConcurrency.enabled')}</FieldTitle>
        <DropdownMenu className="settings-field-menu" ariaLabel={tr('executionConcurrency.enabled')}
          disabled={props.disabled} value={draft.enabled} label={dropdownLabel(enabledOptions, draft.enabled)}
          options={enabledOptions} onChange={value => set({ enabled: value })} />
      </div>
      <div className="settings-field-row">
        <FieldTitle>{tr('executionConcurrency.defaultPerInitiator')}</FieldTitle>
        <input type="text" inputMode="numeric" data-input="executionConcurrency.defaultPerInitiator"
          placeholder={inheritedOr(tr('executionConcurrency.unlimited'))} value={draft.defaultPerInitiator}
          disabled={props.disabled} onChange={event => set({ defaultPerInitiator: event.currentTarget.value })} />
      </div>
      <div className="settings-field-row">
        <FieldTitle>{tr('executionConcurrency.totalPerBot')}</FieldTitle>
        <input type="text" inputMode="numeric" data-input="executionConcurrency.totalPerBot"
          placeholder={inheritedOr(tr('executionConcurrency.unlimited'))} value={draft.totalPerBot}
          disabled={props.disabled} onChange={event => set({ totalPerBot: event.currentTarget.value })} />
      </div>
      <div className="settings-field-row settings-field-row-stacked">
        <FieldTitle help={tr('executionConcurrency.perInitiatorHelp')}>{tr('executionConcurrency.perInitiator')}</FieldTitle>
        <textarea rows={3} data-input="executionConcurrency.perInitiator" placeholder={'ou_example=2\n__missing_creator__=1'}
          value={draft.perInitiator} disabled={props.disabled} onChange={event => set({ perInitiator: event.currentTarget.value })} />
      </div>
      <div className="settings-field-row">
        <FieldTitle>{tr('executionConcurrency.maxQueuedSessions')}</FieldTitle>
        <input type="number" min={0} step={1} data-input="executionConcurrency.maxQueuedSessions"
          placeholder={inheritedOr('1000')} value={draft.maxQueuedSessions} disabled={props.disabled}
          onChange={event => set({ maxQueuedSessions: event.currentTarget.value })} />
      </div>
      <div className="settings-field-row">
        <FieldTitle>{tr('executionConcurrency.maxWaitMs')}</FieldTitle>
        <input type="number" min={1} step={1} data-input="executionConcurrency.maxWaitMs"
          placeholder={inheritedOr('1800000')} value={draft.maxWaitMs} disabled={props.disabled}
          onChange={event => set({ maxWaitMs: event.currentTarget.value })} />
      </div>
      <div className="settings-field-row">
        <FieldTitle>{tr('executionConcurrency.maxInputsPerSession')}</FieldTitle>
        <input type="number" min={1} step={1} data-input="executionConcurrency.maxInputsPerSession"
          placeholder={inheritedOr('128')} value={draft.maxInputsPerSession} disabled={props.disabled}
          onChange={event => set({ maxInputsPerSession: event.currentTarget.value })} />
      </div>
      <div className="settings-field-row">
        <FieldTitle>{tr('executionConcurrency.maxInputBytes')}</FieldTitle>
        <input type="number" min={1} step={1} data-input="executionConcurrency.maxInputBytes"
          placeholder={inheritedOr('1048576')} value={draft.maxInputBytes} disabled={props.disabled}
          onChange={event => set({ maxInputBytes: event.currentTarget.value })} />
      </div>
      <div className="settings-field-row">
        <FieldTitle help={tr('executionConcurrency.exemptScheduledPerCreatorHelp')}>{tr('executionConcurrency.exemptScheduledPerCreator')}</FieldTitle>
        <DropdownMenu className="settings-field-menu" ariaLabel={tr('executionConcurrency.exemptScheduledPerCreator')}
          disabled={props.disabled} value={draft.exemptScheduledPerCreator}
          label={dropdownLabel(enabledOptions, draft.exemptScheduledPerCreator)} options={enabledOptions}
          onChange={value => set({ exemptScheduledPerCreator: value })} />
      </div>
      <div className="settings-field-row">
        <FieldTitle help={tr('executionConcurrency.queueStrategyHelp')}>{tr('executionConcurrency.queueStrategy')}</FieldTitle>
        <DropdownMenu className="settings-field-menu" ariaLabel={tr('executionConcurrency.queueStrategy')}
          disabled={props.disabled} value={draft.queueStrategy} label={dropdownLabel(queueOptions, draft.queueStrategy)}
          options={queueOptions} onChange={value => set({ queueStrategy: value })} />
      </div>
      <div className="settings-field-row">
        <FieldTitle>{tr('executionConcurrency.warmContinuationWindowMs')}</FieldTitle>
        <input type="text" inputMode="numeric" data-input="executionConcurrency.warmContinuationWindowMs"
          placeholder={inheritedOr('1200000')} value={draft.warmContinuationWindowMs} disabled={props.disabled}
          onChange={event => set({ warmContinuationWindowMs: event.currentTarget.value })} />
      </div>
      <div className="settings-field-row">
        <FieldTitle help={tr('executionConcurrency.releaseOnDeliveredFinalHelp')}>{tr('executionConcurrency.releaseOnDeliveredFinal')}</FieldTitle>
        <DropdownMenu className="settings-field-menu" ariaLabel={tr('executionConcurrency.releaseOnDeliveredFinal')}
          disabled={props.disabled} value={draft.releaseOnDeliveredFinal}
          label={dropdownLabel(booleanOptions(true), draft.releaseOnDeliveredFinal)} options={booleanOptions(true)}
          onChange={value => set({ releaseOnDeliveredFinal: value })} />
      </div>
      <div className="settings-field-row">
        <FieldTitle help={tr('executionConcurrency.staleExecutionReleaseHelp')}>{tr('executionConcurrency.staleExecutionRelease')}</FieldTitle>
        <DropdownMenu className="settings-field-menu" ariaLabel={tr('executionConcurrency.staleExecutionRelease')}
          disabled={props.disabled} value={draft.staleExecutionRelease}
          label={dropdownLabel(booleanOptions(false), draft.staleExecutionRelease)} options={booleanOptions(false)}
          onChange={value => set({ staleExecutionRelease: value })} />
      </div>
      <div className="settings-field-row">
        <FieldTitle>{tr('executionConcurrency.maxColdStartsPerDrain')}</FieldTitle>
        <input type="text" inputMode="numeric" data-input="executionConcurrency.maxColdStartsPerDrain"
          placeholder={inheritedOr(tr('executionConcurrency.unlimited'))} value={draft.maxColdStartsPerDrain} disabled={props.disabled}
          onChange={event => set({ maxColdStartsPerDrain: event.currentTarget.value })} />
      </div>
      <div className="settings-field-row">
        <FieldTitle>{tr('executionConcurrency.coldStartSpacingMs')}</FieldTitle>
        <input type="number" min={1} step={1} data-input="executionConcurrency.coldStartSpacingMs"
          placeholder={inheritedOr('1000')} value={draft.coldStartSpacingMs} disabled={props.disabled}
          onChange={event => set({ coldStartSpacingMs: event.currentTarget.value })} />
      </div>
      <div className="settings-field-row">
        <FieldTitle>{tr('executionConcurrency.postTerminalIdleGraceMs')}</FieldTitle>
        <input type="number" min={1} step={1} data-input="executionConcurrency.postTerminalIdleGraceMs"
          placeholder={inheritedOr('5000')} value={draft.postTerminalIdleGraceMs} disabled={props.disabled}
          onChange={event => set({ postTerminalIdleGraceMs: event.currentTarget.value })} />
      </div>
      <div className="settings-field-row">
        <FieldTitle>{tr('executionConcurrency.postTerminalStaleMs')}</FieldTitle>
        <input type="text" inputMode="numeric" data-input="executionConcurrency.postTerminalStaleMs"
          placeholder={inheritedOr('600000')} value={draft.postTerminalStaleMs} disabled={props.disabled}
          onChange={event => set({ postTerminalStaleMs: event.currentTarget.value })} />
      </div>
      <div className="settings-field-row">
        <FieldTitle>{tr('executionConcurrency.idleUnsettledStaleMs')}</FieldTitle>
        <input type="text" inputMode="numeric" data-input="executionConcurrency.idleUnsettledStaleMs"
          placeholder={inheritedOr('120000')} value={draft.idleUnsettledStaleMs} disabled={props.disabled}
          onChange={event => set({ idleUnsettledStaleMs: event.currentTarget.value })} />
      </div>
      <div className="settings-field-row">
        <FieldTitle>{tr('executionConcurrency.reservedStaleMs')}</FieldTitle>
        <input type="text" inputMode="numeric" data-input="executionConcurrency.reservedStaleMs"
          placeholder={inheritedOr('180000')} value={draft.reservedStaleMs} disabled={props.disabled}
          onChange={event => set({ reservedStaleMs: event.currentTarget.value })} />
      </div>
      <div className="settings-field-row">
        <FieldTitle>{tr('executionConcurrency.usageLimitReleaseMs')}</FieldTitle>
        <input type="text" inputMode="numeric" data-input="executionConcurrency.usageLimitReleaseMs"
          placeholder={inheritedOr('120000')} value={draft.usageLimitReleaseMs} disabled={props.disabled}
          onChange={event => set({ usageLimitReleaseMs: event.currentTarget.value })} />
      </div>
      <div className="settings-field-row">
        <FieldTitle>{tr('executionConcurrency.reconciliationStaleMs')}</FieldTitle>
        <input type="text" inputMode="numeric" data-input="executionConcurrency.reconciliationStaleMs"
          placeholder={inheritedOr('300000')} value={draft.reconciliationStaleMs} disabled={props.disabled}
          onChange={event => set({ reconciliationStaleMs: event.currentTarget.value })} />
      </div>
      <div className="settings-field-row">
        <FieldTitle>{tr('executionConcurrency.executionStaleMs')}</FieldTitle>
        <input type="text" inputMode="numeric" data-input="executionConcurrency.executionStaleMs"
          placeholder={inheritedOr('1800000')} value={draft.executionStaleMs} disabled={props.disabled}
          onChange={event => set({ executionStaleMs: event.currentTarget.value })} />
      </div>
      {!previewError ? <small data-execution-concurrency-effective>{effective.enabled
        ? tr('executionConcurrency.effectiveOn', { perCreator: limitText(effective.defaultPerInitiator),
          total: limitText(effective.totalPerBot), queued: effective.maxQueuedSessions })
        : tr('executionConcurrency.effectiveOff')}</small> : null}
      <div className="actions">
        <button type="button" className="primary" data-action="save-execution-concurrency" disabled={props.disabled}
          onClick={() => { if (previewError) { setError(previewError); return; } setError(null); void props.onSave(preview); }}>
          {tr('executionConcurrency.save')}
        </button>
        <button type="button" data-action="clear-execution-concurrency" disabled={props.disabled}
          onClick={() => { setError(null); void props.onSave(null); }}>
          {tr(props.scope === 'bot' ? 'executionConcurrency.clearBot' : 'executionConcurrency.clearGlobal')}
        </button>
        {error || previewError ? <small className="is-error" data-execution-concurrency-error>{`✗ ${error ?? previewError}`}</small> : null}
      </div>
    </div>
  );
}
