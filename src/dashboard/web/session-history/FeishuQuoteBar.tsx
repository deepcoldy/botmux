import type React from 'react';
import { t } from '../ui.js';
import type { HistoryMessageItem } from './types.js';

function quoteSnippet(message: HistoryMessageItem): string {
  if (message.deleted) return t('sessions.history.quoteRecalled');
  if (message.card?.header?.title) return `[${message.card.header.title}]`;
  const text = String(message.content ?? '').replace(/\s+/g, ' ').trim();
  if (text) return text.length > 96 ? `${text.slice(0, 96)}…` : text;
  if (message.msgType === 'image') return '[图片]';
  if (message.msgType === 'file') return '[文件]';
  if (message.msgType === 'audio') return '[语音]';
  if (message.msgType === 'media') return '[视频]';
  if (message.msgType === 'merge_forward') return `[${t('sessions.history.mergeForwardTitle')}]`;
  return `[${message.msgType ?? 'message'}]`;
}

export function FeishuQuoteBar(props: {
  parentId: string;
  quotedMessage?: HistoryMessageItem;
  ownerOpenId?: string;
  onJump?: (messageId: string) => void;
}): React.JSX.Element {
  const target = props.quotedMessage;
  const senderLabel = target
    ? (target.senderName
      || (target.senderType === 'user' && props.ownerOpenId && target.senderId === props.ownerOpenId
        ? t('sessions.history.owner')
        : target.senderType === 'user'
          ? t('sessions.history.user')
          : t('sessions.history.bot')))
    : '';
  const snippet = target ? quoteSnippet(target) : t('sessions.history.quoteMissing');
  const clickable = Boolean(target?.messageId && props.onJump);

  return (
    <button
      type="button"
      className={`fh-quote-bar${clickable ? ' is-clickable' : ''}`}
      disabled={!clickable}
      title={clickable ? t('sessions.history.quoteJump') : snippet}
      onClick={() => {
        if (target?.messageId && props.onJump) props.onJump(target.messageId);
      }}
    >
      <span className="fh-quote-accent" aria-hidden="true" />
      <span className="fh-quote-content">
        {senderLabel ? <span className="fh-quote-sender">{senderLabel}: </span> : null}
        <span className="fh-quote-text">{snippet}</span>
      </span>
    </button>
  );
}
