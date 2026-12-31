import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  FEISHU_REACTION_EMOJIS,
  feishuReactionDocsUrl,
  feishuReactionEmojiLabel,
  getRecommendedFeishuReactionEmojis,
  lookupFeishuReactionEmoji,
  suggestFeishuReactionEmojiCase,
  type FeishuReactionEmojiEntry,
  type FeishuReactionEmojiRole,
} from '../../core/feishu-reaction-emojis.js';
import { parseReactionEmoji, REACTION_EMOJI_DEFAULTS, type ReactionEmojiKey } from '../../core/reaction-emoji.js';
import { useDashboardLocale, useT } from './react-hooks.js';

const PRIMARY_CHIP_COUNT = 6;

type ReactionEmojiFieldBaseProps = {
  title: ReactNode;
  disabled: boolean;
  role?: FeishuReactionEmojiRole;
  defaultCode?: string;
  allowDisableEmpty?: boolean;
  inputId?: string;
  inputTestId?: string;
  inputAriaLabel?: string;
  helpText?: ReactNode;
  showDocsLink?: boolean;
  invalidText?: string;
};

export type ReactionEmojiFieldProps =
  | (ReactionEmojiFieldBaseProps & {
      field: ReactionEmojiKey;
      value: string | null;
      onSave(value: string | null): Promise<boolean>;
      onChange?: undefined;
      validate?: undefined;
    })
  | (ReactionEmojiFieldBaseProps & {
      field: string;
      role: FeishuReactionEmojiRole;
      value: string;
      defaultCode: string;
      onChange(value: string): void;
      onSave?: undefined;
      validate?(raw: string): boolean;
    });

function formatEntryPreview(entry: FeishuReactionEmojiEntry, locale: 'zh' | 'en'): string {
  const label = feishuReactionEmojiLabel(entry, locale);
  return `${entry.glyph ? `${entry.glyph} ` : ''}${entry.code} · ${label}`;
}

export function ReactionEmojiField(props: ReactionEmojiFieldProps) {
  const tr = useT();
  const locale = useDashboardLocale();
  const saveMode = typeof props.onSave === 'function';
  const [draft, setDraft] = useState(props.value ?? '');
  const [moreOpen, setMoreOpen] = useState(false);
  const displayedValue = useRef(props.value);

  useEffect(() => {
    if (!saveMode) return;
    displayedValue.current = props.value;
    setDraft(props.value ?? '');
  }, [saveMode, props.value]);

  const currentValue = saveMode ? draft : props.value;
  const trimmed = currentValue.trim();
  const effectiveRole: FeishuReactionEmojiRole = props.role
    ?? (props.field === 'doneReactionEmoji' ? 'done' : 'processing');
  const defaultCode = props.defaultCode
    ?? (props.field === 'receivedReactionEmoji' || props.field === 'doneReactionEmoji'
      ? REACTION_EMOJI_DEFAULTS[props.field]
      : '');
  const allowDisableEmpty = !saveMode && props.allowDisableEmpty === true;
  const inputId = props.inputId ?? `bd-${props.field}`;

  const parsedSave = saveMode ? parseReactionEmoji(trimmed ? currentValue : null) : null;
  const controlledValid = saveMode
    ? true
    : trimmed === ''
      ? true
      : props.validate
        ? props.validate(trimmed)
        : parseReactionEmoji(trimmed).ok;
  const isValid = saveMode ? parsedSave!.ok : controlledValid;
  const dirty = saveMode ? draft !== (props.value ?? '') : false;
  const showInvalid = saveMode ? (dirty && !isValid) : !isValid;

  const updateValue = (next: string): void => {
    if (props.disabled) return;
    if (saveMode) setDraft(next);
    else props.onChange(next);
  };

  const save = (): void => {
    if (!saveMode || props.disabled || !dirty || !parsedSave?.ok) return;
    const submitted = draft;
    void props.onSave(parsedSave.value).then(saved => {
      const settledValue = saved ? parsedSave.value : displayedValue.current;
      setDraft(current => current === submitted ? settledValue ?? '' : current);
    });
  };

  const exactEntry = trimmed ? lookupFeishuReactionEmoji(trimmed) : undefined;
  const caseSuggestion = trimmed && !exactEntry ? suggestFeishuReactionEmojiCase(trimmed) : undefined;
  const defaultEntry = defaultCode ? lookupFeishuReactionEmoji(defaultCode) : undefined;
  const activeCode = allowDisableEmpty ? trimmed : (trimmed || defaultCode);

  const { primaryChips, extraChips } = useMemo(() => {
    const recommended = getRecommendedFeishuReactionEmojis(effectiveRole);
    const primary = recommended.slice(0, PRIMARY_CHIP_COUNT);
    const primarySet = new Set(primary.map(entry => entry.code));
    const remainingRecommended = recommended.slice(PRIMARY_CHIP_COUNT);
    const recommendedSet = new Set(recommended.map(entry => entry.code));
    const otherEntries = FEISHU_REACTION_EMOJIS.filter(entry => !recommendedSet.has(entry.code));
    return {
      primaryChips: primary,
      extraChips: [...remainingRecommended, ...otherEntries].filter(entry => !primarySet.has(entry.code)),
    };
  }, [effectiveRole]);

  const showRestoreDefault = allowDisableEmpty
    ? Boolean(defaultCode && trimmed !== defaultCode)
    : saveMode
      ? Boolean(trimmed !== '')
      : Boolean(defaultCode && trimmed !== '' && trimmed !== defaultCode);
  const showDisableEmpty = allowDisableEmpty && trimmed !== '';

  const renderChip = (entry: FeishuReactionEmojiEntry) => {
    const selected = activeCode !== '' && activeCode === entry.code;
    const label = feishuReactionEmojiLabel(entry, locale);
    return (
      <button
        key={entry.code}
        type="button"
        className={`reaction-emoji-chip${selected ? ' is-selected' : ''}`}
        aria-pressed={selected}
        data-reaction-chip={entry.code}
        data-selected={selected ? 'true' : 'false'}
        disabled={props.disabled}
        onClick={() => updateValue(entry.code)}
      >
        {entry.glyph ? <span className="reaction-emoji-chip-glyph" aria-hidden="true">{entry.glyph}</span> : null}
        <code className="reaction-emoji-chip-code">{entry.code}</code>
        <span className="reaction-emoji-chip-label">{label}</span>
      </button>
    );
  };

  return (
    <div className="bd-field bd-reaction-field reaction-emoji-field" data-reaction-field={props.field} data-reaction-role={effectiveRole}>
      <label htmlFor={inputId}>{props.title}</label>
      <div className="bd-reaction-field-actions">
        <input
          id={inputId}
          data-input={props.field}
          data-testid={props.inputTestId}
          aria-label={props.inputAriaLabel}
          type="text"
          maxLength={128}
          value={currentValue}
          disabled={props.disabled}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-invalid={showInvalid}
          placeholder={allowDisableEmpty ? '' : defaultCode}
          onChange={event => updateValue(event.currentTarget.value)}
          onKeyDown={saveMode ? event => { if (event.key === 'Enter') { event.preventDefault(); save(); } } : undefined}
        />
        {saveMode ? (
          <>
            <button
              type="button"
              data-action={`save-${props.field}`}
              disabled={props.disabled || !dirty || !isValid}
              onClick={save}
            >{tr('botDefaults.save')}</button>
            {dirty ? (
              <button
                type="button"
                disabled={props.disabled}
                onClick={() => setDraft(props.value ?? '')}
              >{tr('reactionEmoji.cancel')}</button>
            ) : null}
          </>
        ) : null}
      </div>

      {!showInvalid ? (
        trimmed === '' ? (
          allowDisableEmpty ? (
            <div className="reaction-emoji-meaning is-disabled" data-reaction-meaning="" data-reaction-meaning-state="disabled">
              {tr('reactionEmoji.meaningDisabled')}
            </div>
          ) : (
            <div className="reaction-emoji-meaning is-default" data-reaction-meaning="" data-reaction-meaning-state="default">
              {tr('reactionEmoji.meaningDefault', {
                preview: defaultEntry ? formatEntryPreview(defaultEntry, locale) : defaultCode,
              })}
            </div>
          )
        ) : exactEntry ? (
          <div
            className="reaction-emoji-meaning is-known"
            data-reaction-meaning=""
            data-reaction-meaning-state="known"
            data-reaction-code={exactEntry.code}
          >
            {formatEntryPreview(exactEntry, locale)}
          </div>
        ) : caseSuggestion ? (
          <div
            className="reaction-emoji-case-warning"
            data-reaction-case-warning={caseSuggestion.code}
            role="status"
          >
            <span>{tr('reactionEmoji.caseMismatch', {
              code: caseSuggestion.code,
              label: feishuReactionEmojiLabel(caseSuggestion, locale),
            })}</span>
            <button
              type="button"
              className="reaction-emoji-inline-btn"
              data-action={`fix-case-${props.field}`}
              disabled={props.disabled}
              onClick={() => updateValue(caseSuggestion.code)}
            >{tr('reactionEmoji.caseFix', { code: caseSuggestion.code })}</button>
          </div>
        ) : (
          <div className="reaction-emoji-meaning is-custom" data-reaction-meaning="" data-reaction-meaning-state="custom">
            {tr('reactionEmoji.meaningCustom', { code: trimmed })}
          </div>
        )
      ) : (
        <p className="bd-section-note bd-warn reaction-emoji-error" role="alert">
          {props.invalidText ?? tr('reactionEmoji.invalid')}
        </p>
      )}

      <div className="reaction-emoji-quick-row" data-reaction-chips={props.field} aria-label={tr('reactionEmoji.quickPickLabel')}>
        {primaryChips.map(renderChip)}
        {extraChips.length > 0 ? (
          <button
            type="button"
            className="reaction-emoji-more-toggle"
            data-action={`toggle-more-${props.field}`}
            aria-expanded={moreOpen}
            disabled={props.disabled}
            onClick={() => setMoreOpen(open => !open)}
          >
            {moreOpen
              ? tr('reactionEmoji.moreHide')
              : tr('reactionEmoji.moreShow', { count: extraChips.length })}
          </button>
        ) : null}
      </div>

      {moreOpen && extraChips.length > 0 ? (
        <div className="reaction-emoji-more-grid" data-reaction-more={props.field}>
          {extraChips.map(renderChip)}
        </div>
      ) : null}

      {showDisableEmpty || showRestoreDefault ? (
        <div className="reaction-emoji-utility-actions">
          {showDisableEmpty ? (
            <button
              type="button"
              className="reaction-emoji-inline-btn"
              data-action={`disable-${props.field}`}
              disabled={props.disabled}
              onClick={() => updateValue('')}
            >{tr('reactionEmoji.disableDone')}</button>
          ) : null}
          {showRestoreDefault ? (
            <button
              type="button"
              className="reaction-emoji-inline-btn"
              data-action={`restore-default-${props.field}`}
              disabled={props.disabled}
              onClick={() => updateValue(saveMode ? '' : defaultCode)}
            >{tr('reactionEmoji.restoreDefault', { code: defaultCode })}</button>
          ) : null}
        </div>
      ) : null}

      <p className="bd-section-note reaction-emoji-help">
        {props.helpText ?? tr(allowDisableEmpty ? 'reactionEmoji.allowEmptyHelp' : 'reactionEmoji.defaultHelp', { code: defaultCode })}
        {props.showDocsLink ? (
          <>
            {' '}
            <a
              href={feishuReactionDocsUrl(locale)}
              target="_blank"
              rel="noopener noreferrer"
              data-reaction-emoji-docs
            >{tr('reactionEmoji.docs')}</a>
          </>
        ) : null}
      </p>
    </div>
  );
}
