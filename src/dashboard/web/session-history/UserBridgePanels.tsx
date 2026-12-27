import React from 'react';
import type {
  UserBridgeEmojiDescriptor,
  UserBridgeEmojiGroup,
  UserBridgeMember,
} from './types.js';
import { ComposerIcon, type ComposerIconName } from './ComposerIcons.js';
import type { ComposerFormat } from './composer-document.js';
import { useT } from '../react-hooks.js';

export function MentionPanel(props: {
  query: string;
  members: UserBridgeMember[];
  supportsMentionAll: boolean;
  loading: boolean;
  error?: string | null;
  activeIndex: number;
  onQueryChange: (query: string) => void;
  onActiveIndexChange: (index: number) => void;
  onSelect: (member: UserBridgeMember) => void;
}): React.JSX.Element {
  const tr = useT();
  const entries: UserBridgeMember[] = [
    ...(props.supportsMentionAll ? [{ id: 'all', name: tr('bridge.mention.allName'), kind: 'user' as const, isAll: true }] : []),
    ...props.members,
  ];
  return (
    <div className="ub-popover ub-mention-panel" data-testid="mention-panel" role="dialog" aria-label={tr('bridge.mention.panelAria')}>
      <label className="ub-popover-search">
        <ComposerIcon name="search" size={15} />
        <input
          data-testid="mention-search"
          aria-label={tr('bridge.mention.searchAria')}
          placeholder={tr('bridge.mention.searchPlaceholder')}
          value={props.query}
          onChange={event => props.onQueryChange(event.currentTarget.value)}
        />
      </label>
      <div className="ub-mention-list" role="listbox" aria-label={tr('bridge.mention.listAria')}>
        {props.loading ? <div className="ub-popover-empty">{tr('bridge.mention.loading')}</div> : null}
        {!props.loading && props.error ? <div className="ub-popover-empty" role="alert">{props.error}</div> : null}
        {!props.loading && !props.error && entries.length === 0 ? <div className="ub-popover-empty">{tr('bridge.mention.empty')}</div> : null}
        {!props.loading && !props.error ? entries.map((member, index) => (
          <button
            type="button"
            role="option"
            aria-selected={index === props.activeIndex}
            className={`ub-mention-option${index === props.activeIndex ? ' is-active' : ''}`}
            key={`${member.kind}:${member.id}`}
            data-testid={member.isAll ? 'mention-all-option' : `mention-option-${member.id}`}
            onMouseDown={event => event.preventDefault()}
            onMouseEnter={() => props.onActiveIndexChange(index)}
            onClick={() => props.onSelect(member)}
          >
            <span className={`ub-member-avatar${member.kind === 'bot' ? ' is-bot' : ''}`} aria-hidden="true">
              {member.kind === 'bot' ? 'BOT' : (member.isAll ? '@' : member.name.slice(0, 1).toUpperCase())}
            </span>
            <span className="ub-member-copy">
              <strong>{member.isAll ? tr('bridge.mention.allLabel') : member.name}</strong>
              <small>{member.enName || member.pinyin || (member.isAll ? tr('bridge.mention.allHint') : '')}</small>
            </span>
            {member.kind === 'bot' ? <span className="ub-bot-badge">Bot</span> : null}
          </button>
        )) : null}
      </div>
      <div className="ub-popover-foot">{tr('bridge.mention.footer')}</div>
    </div>
  );
}

export interface EmojiPanelItem extends UserBridgeEmojiDescriptor {
  glyph?: string;
}

export function EmojiPanel(props: {
  query: string;
  emojis: EmojiPanelItem[];
  groups: UserBridgeEmojiGroup[];
  activeGroup: string;
  loading: boolean;
  native: boolean;
  mediaUrl: (emoji: EmojiPanelItem) => string;
  onQueryChange: (query: string) => void;
  onActiveGroupChange: (id: string) => void;
  onSelect: (emoji: EmojiPanelItem) => void;
}): React.JSX.Element {
  const tr = useT();
  const query = props.query.trim().toLocaleLowerCase();
  const group = props.groups.find(item => item.id === props.activeGroup);
  const allowed = group ? new Set(group.keys) : null;
  const visible = props.emojis.filter(emoji => (
    (!allowed || allowed.has(emoji.key))
    && (!query || `${emoji.label} ${emoji.key}`.toLocaleLowerCase().includes(query))
  ));
  return (
    <div className="ub-popover ub-emoji-panel" data-testid="emoji-panel" role="dialog" aria-label={tr('bridge.emoji.panelAria')}>
      <label className="ub-popover-search">
        <ComposerIcon name="search" size={15} />
        <input
          aria-label={tr('bridge.emoji.search')}
          placeholder={tr('bridge.emoji.search')}
          value={props.query}
          onChange={event => props.onQueryChange(event.currentTarget.value)}
        />
      </label>
      {props.groups.length > 1 ? (
        <div className="ub-emoji-groups" role="tablist" aria-label={tr('bridge.emoji.groupsAria')}>
          {props.groups.map(item => (
            <button
              type="button"
              role="tab"
              aria-selected={item.id === props.activeGroup}
              className={item.id === props.activeGroup ? 'is-active' : ''}
              key={item.id}
              onClick={() => props.onActiveGroupChange(item.id)}
            >{item.id}</button>
          ))}
        </div>
      ) : null}
      <div className="ub-emoji-grid" role="listbox" aria-label={tr('bridge.emoji.listAria')}>
        {props.loading ? <div className="ub-popover-empty">{tr('bridge.emoji.loading')}</div> : null}
        {!props.loading && visible.length === 0 ? <div className="ub-popover-empty">{tr('bridge.emoji.empty')}</div> : null}
        {!props.loading ? visible.map(emoji => (
          <button
            type="button"
            className="ub-emoji-option"
            key={`${emoji.key}:${emoji.label}`}
            title={emoji.label}
            aria-label={tr('bridge.emoji.insertAria', { label: emoji.label })}
            onMouseDown={event => event.preventDefault()}
            onClick={() => props.onSelect(emoji)}
          >
            {emoji.glyph ? <span className="ub-emoji-glyph" aria-hidden="true">{emoji.glyph}</span> : (
              <>
                <img
                  src={props.mediaUrl(emoji)}
                  alt=""
                  loading="lazy"
                  onError={event => {
                    event.currentTarget.style.display = 'none';
                    const fallback = event.currentTarget.nextElementSibling as HTMLElement | null;
                    if (fallback) fallback.hidden = false;
                  }}
                />
                <span className="ub-emoji-label-fallback" hidden>{emoji.label}</span>
              </>
            )}
          </button>
        )) : null}
      </div>
      <div className="ub-popover-foot">{props.native ? tr('bridge.emoji.footerNative') : tr('bridge.emoji.footerCommon')}</div>
    </div>
  );
}

const FORMAT_ITEMS: Array<{ id: ComposerFormat; labelKey: string; text?: string; icon?: ComposerIconName }> = [
  { id: 'bold', labelKey: 'bridge.format.bold', text: 'B' },
  { id: 'italic', labelKey: 'bridge.format.italic', text: 'I' },
  { id: 'strikeThrough', labelKey: 'bridge.format.strikeThrough', text: 'S' },
  { id: 'inlineCode', labelKey: 'bridge.format.inlineCode', text: '</>' },
  { id: 'codeBlock', labelKey: 'bridge.format.codeBlock', text: '{ }' },
  { id: 'link', labelKey: 'bridge.format.link', icon: 'link' },
  { id: 'unorderedList', labelKey: 'bridge.format.unorderedList', text: '• ≡' },
  { id: 'orderedList', labelKey: 'bridge.format.orderedList', text: '1. ≡' },
  { id: 'quote', labelKey: 'bridge.format.quote', icon: 'quote' },
];

export function FormatToolbar(props: {
  onAction: (format: ComposerFormat) => void;
}): React.JSX.Element {
  const tr = useT();
  return (
    <div className="ub-format-toolbar" data-testid="format-toolbar" role="toolbar" aria-label={tr('bridge.format.toolbarAria')}>
      {FORMAT_ITEMS.map(item => {
        const label = tr(item.labelKey);
        return (
          <button
            type="button"
            key={item.id}
            className={`ub-format-button ub-format-${item.id}`}
            aria-label={label}
            title={label}
            data-testid={`format-${item.id}`}
            onMouseDown={event => event.preventDefault()}
            onClick={() => props.onAction(item.id)}
          >
            {item.icon ? <ComposerIcon name={item.icon} size={15} /> : item.text}
          </button>
        );
      })}
    </div>
  );
}

export function LinkPopover(props: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
}): React.JSX.Element {
  const tr = useT();
  return (
    <div className="ub-popover ub-link-popover" data-testid="link-popover" role="dialog" aria-label={tr('bridge.link.insert')}>
      <label>
        <span>{tr('bridge.link.urlLabel')}</span>
        <input
          autoFocus
          type="url"
          value={props.value}
          placeholder="https://"
          onChange={event => props.onChange(event.currentTarget.value)}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault();
              props.onSubmit();
            }
          }}
        />
      </label>
      <button type="button" onClick={props.onSubmit}>{tr('bridge.link.insert')}</button>
    </div>
  );
}
