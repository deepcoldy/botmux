import React from 'react';
import type {
  UserBridgeEmojiDescriptor,
  UserBridgeEmojiGroup,
  UserBridgeMember,
} from './types.js';
import { ComposerIcon, type ComposerIconName } from './ComposerIcons.js';
import type { ComposerFormat } from './composer-document.js';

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
  const entries: UserBridgeMember[] = [
    ...(props.supportsMentionAll ? [{ id: 'all', name: '所有人', kind: 'user' as const, isAll: true }] : []),
    ...props.members,
  ];
  return (
    <div className="ub-popover ub-mention-panel" data-testid="mention-panel" role="dialog" aria-label="选择要提及的成员">
      <label className="ub-popover-search">
        <ComposerIcon name="search" size={15} />
        <input
          data-testid="mention-search"
          aria-label="搜索成员"
          placeholder="搜索姓名、拼音或英文名"
          value={props.query}
          onChange={event => props.onQueryChange(event.currentTarget.value)}
        />
      </label>
      <div className="ub-mention-list" role="listbox" aria-label="成员列表">
        {props.loading ? <div className="ub-popover-empty">正在加载成员…</div> : null}
        {!props.loading && props.error ? <div className="ub-popover-empty" role="alert">{props.error}</div> : null}
        {!props.loading && !props.error && entries.length === 0 ? <div className="ub-popover-empty">没有匹配的成员</div> : null}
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
              <strong>{member.isAll ? '@所有人' : member.name}</strong>
              <small>{member.enName || member.pinyin || (member.isAll ? '通知群内所有成员' : '')}</small>
            </span>
            {member.kind === 'bot' ? <span className="ub-bot-badge">Bot</span> : null}
          </button>
        )) : null}
      </div>
      <div className="ub-popover-foot">↑↓ 选择 · Enter 确认 · Esc 关闭</div>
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
  const query = props.query.trim().toLocaleLowerCase();
  const group = props.groups.find(item => item.id === props.activeGroup);
  const allowed = group ? new Set(group.keys) : null;
  const visible = props.emojis.filter(emoji => (
    (!allowed || allowed.has(emoji.key))
    && (!query || `${emoji.label} ${emoji.key}`.toLocaleLowerCase().includes(query))
  ));
  return (
    <div className="ub-popover ub-emoji-panel" data-testid="emoji-panel" role="dialog" aria-label="表情">
      <label className="ub-popover-search">
        <ComposerIcon name="search" size={15} />
        <input
          aria-label="搜索表情"
          placeholder="搜索表情"
          value={props.query}
          onChange={event => props.onQueryChange(event.currentTarget.value)}
        />
      </label>
      {props.groups.length > 1 ? (
        <div className="ub-emoji-groups" role="tablist" aria-label="表情分组">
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
      <div className="ub-emoji-grid" role="listbox" aria-label="表情列表">
        {props.loading ? <div className="ub-popover-empty">正在加载表情…</div> : null}
        {!props.loading && visible.length === 0 ? <div className="ub-popover-empty">没有匹配的表情</div> : null}
        {!props.loading ? visible.map(emoji => (
          <button
            type="button"
            className="ub-emoji-option"
            key={`${emoji.key}:${emoji.label}`}
            title={emoji.label}
            aria-label={`插入表情 ${emoji.label}`}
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
      <div className="ub-popover-foot">{props.native ? '原生表情 · 点击插入' : '常用表情 · 点击插入'}</div>
    </div>
  );
}

const FORMAT_ITEMS: Array<{ id: ComposerFormat; label: string; text?: string; icon?: ComposerIconName }> = [
  { id: 'bold', label: '加粗', text: 'B' },
  { id: 'italic', label: '斜体', text: 'I' },
  { id: 'strikeThrough', label: '删除线', text: 'S' },
  { id: 'inlineCode', label: '行内代码', text: '</>' },
  { id: 'codeBlock', label: '代码块', text: '{ }' },
  { id: 'link', label: '链接', icon: 'link' },
  { id: 'unorderedList', label: '无序列表', text: '• ≡' },
  { id: 'orderedList', label: '有序列表', text: '1. ≡' },
  { id: 'quote', label: '引用', icon: 'quote' },
];

export function FormatToolbar(props: {
  onAction: (format: ComposerFormat) => void;
}): React.JSX.Element {
  return (
    <div className="ub-format-toolbar" data-testid="format-toolbar" role="toolbar" aria-label="富文本格式">
      {FORMAT_ITEMS.map(item => (
        <button
          type="button"
          key={item.id}
          className={`ub-format-button ub-format-${item.id}`}
          aria-label={item.label}
          title={item.label}
          data-testid={`format-${item.id}`}
          onMouseDown={event => event.preventDefault()}
          onClick={() => props.onAction(item.id)}
        >
          {item.icon ? <ComposerIcon name={item.icon} size={15} /> : item.text}
        </button>
      ))}
    </div>
  );
}

export function LinkPopover(props: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
}): React.JSX.Element {
  return (
    <div className="ub-popover ub-link-popover" data-testid="link-popover" role="dialog" aria-label="插入链接">
      <label>
        <span>链接地址</span>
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
      <button type="button" onClick={props.onSubmit}>插入链接</button>
    </div>
  );
}
