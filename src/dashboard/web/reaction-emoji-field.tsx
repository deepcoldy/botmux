import { useEffect, useRef, useState, type ReactNode } from 'react';
import { parseReactionEmoji, REACTION_EMOJI_DEFAULTS, type ReactionEmojiKey } from '../../core/reaction-emoji.js';
import { useT } from './react-hooks.js';

export function ReactionEmojiField(props: {
  field: ReactionEmojiKey; title: ReactNode; value: string | null;
  disabled: boolean; onSave(value: string | null): Promise<boolean>;
}) {
  const tr = useT();
  const [draft, setDraft] = useState(props.value ?? '');
  const displayedValue = useRef(props.value);
  useEffect(() => {
    displayedValue.current = props.value;
    setDraft(props.value ?? '');
  }, [props.value]);
  const parsed = parseReactionEmoji(draft.trim() ? draft : null);
  const dirty = draft !== (props.value ?? '');
  const save = () => {
    if (props.disabled || !dirty || !parsed.ok) return;
    const submitted = draft;
    void props.onSave(parsed.value).then(saved => {
      const settledValue = saved ? parsed.value : displayedValue.current;
      setDraft(current => current === submitted ? settledValue ?? '' : current);
    });
  };
  return <div className="bd-field bd-reaction-field" data-reaction-field={props.field}>
    <label htmlFor={`bd-${props.field}`}>{props.title}</label>
    <div className="bd-reaction-field-actions">
      <input id={`bd-${props.field}`} data-input={props.field} type="text"
        value={draft} disabled={props.disabled} autoComplete="off" autoCapitalize="none" spellCheck={false}
        aria-invalid={dirty && !parsed.ok} placeholder={REACTION_EMOJI_DEFAULTS[props.field]}
        onChange={event => setDraft(event.currentTarget.value)}
        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); save(); } }} />
      <button type="button" data-action={`save-${props.field}`} disabled={props.disabled || !dirty || !parsed.ok}
        onClick={save}>{tr('botDefaults.save')}</button>
      {dirty && <button type="button" disabled={props.disabled}
        onClick={() => setDraft(props.value ?? '')}>{tr('reactionEmoji.cancel')}</button>}
    </div>
    <p className="bd-section-note">{tr('reactionEmoji.defaultHelp', { code: REACTION_EMOJI_DEFAULTS[props.field] })}</p>
    {dirty && !parsed.ok && <p className="bd-section-note bd-warn" role="alert">{tr('reactionEmoji.invalid')}</p>}
  </div>;
}
