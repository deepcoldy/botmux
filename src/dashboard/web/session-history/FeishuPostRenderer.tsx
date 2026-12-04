import type React from 'react';
import { useState } from 'react';
import { copyText } from '../clipboard.js';
import { t, ui } from '../ui.js';
import { renderFeishuMarkdownHtml } from './markdown.js';
import {
  FeishuAudioPlayer,
  FeishuFileCard,
  FeishuImageThumb,
  FeishuSticker,
  FeishuVideoPlayer,
  type LightboxImage,
} from './FeishuMediaRenderer.js';
import {
  emojiGlyphForType,
  isSafeHttpUrl,
  rawHtml,
  type HistoryMention,
  type HistoryMessagePart,
  type HistoryTextStyle,
} from './types.js';
import { copyMarkdownFence } from './markdown-copy.js';

function CodeBlockView(props: { code: string; language?: string }): React.JSX.Element {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void copyText(props.code).then(ok => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="fh-code-block">
      <div className="fh-code-head">
        <span className="fh-code-lang">{props.language || 'code'}</span>
        <button type="button" className="fh-code-copy" onClick={handleCopy}>
          {copied ? t('sessions.history.copied') : t('sessions.history.copyCode')}
        </button>
      </div>
      <pre className="fh-code-pre"><code>{props.code}</code></pre>
    </div>
  );
}

function wrapStyledText(node: React.ReactNode, styles?: readonly HistoryTextStyle[]): React.ReactNode {
  if (!styles || styles.length === 0) return node;
  let out = node;
  if (styles.includes('code')) out = <code className="fh-inline-code">{out}</code>;
  if (styles.includes('bold')) out = <strong>{out}</strong>;
  if (styles.includes('italic')) out = <em>{out}</em>;
  if (styles.includes('underline')) out = <span className="fh-underline">{out}</span>;
  if (styles.includes('lineThrough')) out = <del>{out}</del>;
  return out;
}

export interface FeishuPostRendererProps {
  sessionId: string;
  messageId: string;
  parts?: readonly HistoryMessagePart[];
  fallbackContent?: string;
  mentions?: readonly HistoryMention[];
  onOpenLightbox?: (img: LightboxImage) => void;
  onOpenMergeForward?: (messageId: string, title?: string) => void;
}

function agendaTime(label: string, ms?: number): React.JSX.Element | null {
  if (ms === undefined) return null;
  const date = new Date(ms);
  const text = date.toLocaleString(ui.locale, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
  });
  return <div>{label} <time dateTime={date.toISOString()}>{text}</time></div>;
}

function renderPart(
  part: HistoryMessagePart,
  key: string,
  props: FeishuPostRendererProps,
): React.ReactNode {
  switch (part.type) {
    case 'title':
      return <div key={key} className="fh-post-title">{part.text}</div>;
    case 'paragraph':
      return (
        <div key={key} className="fh-post-paragraph">
          {part.children.map((child, idx) => renderPart(child, `${key}-${idx}`, props))}
        </div>
      );
    case 'text':
      return <span key={key}>{wrapStyledText(part.text, part.style)}</span>;
    case 'link': {
      const inner = wrapStyledText(part.text || part.href, part.style);
      if (!isSafeHttpUrl(part.href)) return <span key={key}>{inner}</span>;
      return (
        <a
          key={key}
          className="fh-link"
          href={part.href}
          target="_blank"
          rel="noopener noreferrer nofollow"
        >
          {inner}
        </a>
      );
    }
    case 'mention':
      return (
        <span key={key} className={`fh-mention${part.isAll ? ' fh-mention-all' : ''}`}>
          @{part.name}
        </span>
      );
    case 'code_block':
      return <CodeBlockView key={key} code={part.code} language={part.language} />;
    case 'markdown': {
      const html = renderFeishuMarkdownHtml(part.text, {
        sessionId: props.sessionId,
        messageId: props.messageId,
        mentions: props.mentions,
        copyFences: true,
      });
      return (
        <div
          key={key}
          className="fh-markdown"
          dangerouslySetInnerHTML={rawHtml(html)}
          onClick={event => {
            const target = event.target as HTMLElement | null;
            void copyMarkdownFence(target);
            const src = target?.getAttribute?.('data-fh-lightbox-src');
            if (src) {
              props.onOpenLightbox?.({ src, alt: target?.getAttribute('data-fh-lightbox-alt') ?? undefined });
            }
          }}
        />
      );
    }
    case 'hr':
      return <hr key={key} className="fh-hr" />;
    case 'br':
      return <br key={key} />;
    case 'image':
      return (
        <FeishuImageThumb
          key={key}
          sessionId={props.sessionId}
          messageId={props.messageId}
          imageKey={part.imageKey}
          width={part.width}
          height={part.height}
          alt={part.alt}
          onOpenLightbox={props.onOpenLightbox}
        />
      );
    case 'file':
      return (
        <FeishuFileCard
          key={key}
          sessionId={props.sessionId}
          messageId={props.messageId}
          fileKey={part.fileKey}
          fileName={part.fileName}
          fileSize={part.fileSize}
        />
      );
    case 'audio':
      return (
        <FeishuAudioPlayer
          key={key}
          sessionId={props.sessionId}
          messageId={props.messageId}
          fileKey={part.fileKey}
          durationMs={part.durationMs}
        />
      );
    case 'video':
      return (
        <FeishuVideoPlayer
          key={key}
          sessionId={props.sessionId}
          messageId={props.messageId}
          fileKey={part.fileKey}
          imageKey={part.imageKey}
          fileName={part.fileName}
          durationMs={part.durationMs}
        />
      );
    case 'sticker':
      return (
        <FeishuSticker
          key={key}
          sessionId={props.sessionId}
          messageId={props.messageId}
          fileKey={part.fileKey}
        />
      );
    case 'emotion':
      return <span key={key} className="fh-inline-emotion" title={part.emojiType}>{emojiGlyphForType(part.emojiType)}</span>;
    case 'merge_forward':
      return (
        <button
          key={key}
          type="button"
          className="fh-merge-forward-card"
          onClick={() => props.onOpenMergeForward?.(part.messageId || props.messageId, part.title)}
        >
          <span className="fh-merge-forward-head">
            <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <rect x="2" y="2.5" width="12" height="11" rx="2" />
              <path d="M4.5 6h7M4.5 9h5" strokeLinecap="round" />
            </svg>
            <span className="fh-merge-forward-title">{part.title || t('sessions.history.mergeForwardTitle')}</span>
          </span>
          <span className="fh-merge-forward-foot">{t('sessions.history.mergeForwardAction')} →</span>
        </button>
      );
    case 'vote':
      return <div key={key} className="fh-vote">
        <span className="fh-share-kind">{t('sessions.history.vote')}</span>
        {part.topic ? <strong>{part.topic}</strong> : null}
        {part.options.length ? <ul>{part.options.map((choice, index) => <li key={index}>{choice}</li>)}</ul> : null}
      </div>;
    case 'share_chat':
      return (
        <div key={key} className="fh-share-chip">
          <span className="fh-share-kind">{t('sessions.history.shareChat')}</span>
          <span className="fh-share-name">{part.name || part.chatId || t('sessions.history.shareChat')}</span>
        </div>
      );
    case 'share_user':
      return (
        <div key={key} className="fh-share-chip">
          <span className="fh-share-kind">{t('sessions.history.shareUser')}</span>
          <span className="fh-share-name">{part.name || part.userId || t('sessions.history.shareUser')}</span>
        </div>
      );
    case 'calendar':
    case 'task':
      return (
        <div key={key} className="fh-agenda">
          <div className="fh-share-kind">{part.type === 'calendar' ? t('sessions.history.calendar') : t('sessions.history.task')}</div>
          {part.summary && <strong>{part.summary}</strong>}
          {part.type === 'calendar' ? <>
            {agendaTime(t('sessions.history.eventStart'), part.startMs)}
            {agendaTime(t('sessions.history.eventEnd'), part.endMs)}
          </> : agendaTime(t('sessions.history.taskDue'), part.dueMs)}
        </div>
      );
    case 'system':
      return <span key={key} className="fh-system-inline">{part.text}</span>;
    case 'unsupported':
      return <span key={key} className="fh-unsupported-inline">{part.text || `[${part.msgType}]`}</span>;
    default:
      return null;
  }
}

export function FeishuPostRenderer(props: FeishuPostRendererProps): React.JSX.Element {
  const parts = props.parts;
  if (!parts || parts.length === 0) {
    return <div className="fh-plain-text">{props.fallbackContent ?? ''}</div>;
  }
  return (
    <div className="fh-post-body">
      {parts.map((part, index) => renderPart(part, `p-${index}`, props))}
    </div>
  );
}
