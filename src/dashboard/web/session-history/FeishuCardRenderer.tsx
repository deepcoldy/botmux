import type React from 'react';
import { useState } from 'react';
import { t } from '../ui.js';
import { useDashboardLocale } from '../react-hooks.js';
import { renderFeishuMarkdownHtml } from './markdown.js';
import { FeishuImageThumb, type LightboxImage } from './FeishuMediaRenderer.js';
import {
  isSafeHttpUrl,
  rawHtml,
  type HistoryCardData,
  type HistoryMention,
} from './types.js';
import { copyMarkdownFence } from './markdown-copy.js';

const KNOWN_HEADER_TEMPLATES = new Set([
  'blue', 'wathet', 'turquoise', 'green', 'yellow', 'orange',
  'red', 'carmine', 'violet', 'purple', 'indigo', 'grey', 'default',
]);

function normalizeTemplate(raw?: string): string {
  const key = (raw ?? 'default').trim().toLowerCase();
  if (key === 'gray') return 'grey';
  return KNOWN_HEADER_TEMPLATES.has(key) ? key : 'default';
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function extractText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (isObj(v) && typeof v.content === 'string') return v.content;
  if (isObj(v) && typeof v.text === 'string') return v.text;
  return '';
}

function extractButtonUrl(el: Record<string, unknown>): string | undefined {
  const tryUrl = (v: unknown): string | undefined =>
    typeof v === 'string' && isSafeHttpUrl(v) ? v.trim() : undefined;
  const direct = tryUrl(el.url);
  if (direct) return direct;
  if (isObj(el.multi_url)) {
    const mu = tryUrl(el.multi_url.url) ?? tryUrl(el.multi_url.pc_url) ?? tryUrl(el.multi_url.android_url) ?? tryUrl(el.multi_url.ios_url);
    if (mu) return mu;
  }
  if (Array.isArray(el.behaviors)) {
    for (const b of el.behaviors) {
      if (!isObj(b) || b.type !== 'open_url') continue;
      const u = tryUrl(b.default_url) ?? tryUrl(b.pc_url) ?? tryUrl(b.android_url) ?? tryUrl(b.ios_url);
      if (u) return u;
    }
  }
  return undefined;
}

interface CardRenderContext {
  sessionId: string;
  messageId: string;
  mentions?: readonly HistoryMention[];
  onOpenLightbox?: (img: LightboxImage) => void;
}

function MarkdownBlock(props: {
  content: string;
  textSize?: string;
  ctx: CardRenderContext;
}): React.JSX.Element | null {
  const html = renderFeishuMarkdownHtml(props.content, {
    sessionId: props.ctx.sessionId,
    messageId: props.ctx.messageId,
    mentions: props.ctx.mentions,
    copyFences: true,
  });
  if (!html) return null;
  const sizeClass = props.textSize === 'notation' || props.textSize === 'xx-small' || props.textSize === 'x-small'
    ? ' is-notation'
    : props.textSize === 'heading' || props.textSize === 'heading-0' || props.textSize === 'heading-1'
      ? ' is-heading'
      : '';
  return (
    <div
      className={`fh-card-md fh-markdown${sizeClass}`}
      dangerouslySetInnerHTML={rawHtml(html)}
      onClick={event => {
        const target = event.target as HTMLElement | null;
        void copyMarkdownFence(target);
        const src = target?.getAttribute?.('data-fh-lightbox-src');
        if (src) {
          props.ctx.onOpenLightbox?.({ src, alt: target?.getAttribute('data-fh-lightbox-alt') ?? undefined });
        }
      }}
    />
  );
}

function CollapsiblePanelBlock(props: {
  element: Record<string, unknown>;
  ctx: CardRenderContext;
  depth: number;
}): React.JSX.Element {
  const defaultExpanded = props.element.expanded === true;
  const [expanded, setExpanded] = useState(defaultExpanded);
  const headerObj = isObj(props.element.header) ? props.element.header : undefined;
  const titleText = extractText(headerObj?.title) || extractText(props.element.title) || '详情';
  const children = Array.isArray(props.element.elements)
    ? props.element.elements.filter(isObj)
    : [];

  return (
    <div className={`fh-card-panel${expanded ? ' is-expanded' : ''}`}>
      <button
        type="button"
        className="fh-card-panel-head"
        aria-expanded={expanded}
        onClick={() => setExpanded(prev => !prev)}
      >
        <span className="fh-card-panel-title">{titleText}</span>
        <svg
          className="fh-card-panel-chevron"
          viewBox="0 0 16 16"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          aria-hidden="true"
        >
          <path d="M4 6l4 4 4-4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {expanded ? (
        <div className="fh-card-panel-body">
          {children.map((child, i) => (
            <CardElementView key={`cp-${i}`} element={child} ctx={props.ctx} depth={props.depth + 1} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function CardButtonView(props: { element: Record<string, unknown> }): React.JSX.Element {
  const label = extractText(props.element.text) || 'Button';
  const rawType = typeof props.element.type === 'string' ? props.element.type.toLowerCase() : 'default';
  const variant = rawType.startsWith('primary')
    ? 'primary'
    : rawType.startsWith('danger')
      ? 'danger'
      : rawType === 'text' || rawType === 'primary_text' || rawType === 'danger_text'
        ? 'text'
        : 'default';
  const url = extractButtonUrl(props.element);
  const disabled = props.element.disabled === true;

  if (url && !disabled) {
    return (
      <a
        className={`fh-card-btn fh-card-btn-${variant} is-link`}
        href={url}
        target="_blank"
        rel="noopener noreferrer nofollow"
      >
        <span>{label}</span>
        <span className="fh-card-btn-ext" aria-hidden="true">↗</span>
      </a>
    );
  }
  return (
    <span
      className={`fh-card-btn fh-card-btn-${variant} is-readonly`}
      title={t('sessions.history.readOnlyControl')}
      aria-disabled="true"
    >
      {label}
    </span>
  );
}

function CardSelectView(props: { element: Record<string, unknown> }): React.JSX.Element {
  const placeholder = extractText(props.element.placeholder) || '选择';
  const initialVal = typeof props.element.initial_option === 'string' ? props.element.initial_option : '';
  const options = Array.isArray(props.element.options) ? props.element.options.filter(isObj) : [];
  const matched = initialVal
    ? options.find(o => o.value === initialVal)
    : undefined;
  const label = matched ? extractText(matched.text) : placeholder;
  const optionLabels = options.map(o => extractText(o.text)).filter(Boolean);
  const title = optionLabels.length > 0
    ? `${t('sessions.history.readOnlyControl')} (${optionLabels.join(' / ')})`
    : t('sessions.history.readOnlyControl');

  return (
    <span className="fh-card-select" title={title} aria-disabled="true">
      <span className="fh-card-select-label">{label}</span>
      <svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        <path d="M3 4.5 6 7.5 9 4.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}

function CardTableView(props: { element: Record<string, unknown>; ctx: CardRenderContext }): React.JSX.Element | null {
  const columns = Array.isArray(props.element.columns) ? props.element.columns.filter(isObj) : [];
  const rows = Array.isArray(props.element.rows) ? props.element.rows.filter(isObj) : [];
  if (columns.length === 0) return null;

  return (
    <div className="fh-card-table-wrap">
      <table className="fh-card-table">
        <thead>
          <tr>
            {columns.map((col, idx) => {
              const name = typeof col.display_name === 'string' && col.display_name
                ? col.display_name
                : String(col.name ?? `Col ${idx + 1}`);
              const align = col.horizontal_align === 'center' || col.horizontal_align === 'right'
                ? col.horizontal_align
                : 'left';
              return (
                <th key={String(col.name ?? idx)} style={{ textAlign: align }}>
                  {name}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rIdx) => (
            <tr key={rIdx}>
              {columns.map((col, cIdx) => {
                const colKey = String(col.name ?? '');
                const dataType = typeof col.data_type === 'string' ? col.data_type : 'text';
                const align = col.horizontal_align === 'center' || col.horizontal_align === 'right'
                  ? col.horizontal_align
                  : 'left';
                const rawVal = row[colKey];
                let cell: React.ReactNode;
                if (dataType === 'lark_md' && typeof rawVal === 'string') {
                  cell = <MarkdownBlock content={rawVal} ctx={props.ctx} />;
                } else if (dataType === 'options' && Array.isArray(rawVal)) {
                  cell = (
                    <span className="fh-table-tags">
                      {rawVal.map((opt, oIdx) => {
                        const text = isObj(opt) ? extractText(opt.text ?? opt) : String(opt ?? '');
                        const color = isObj(opt) && typeof opt.color === 'string' ? opt.color.toLowerCase() : 'blue';
                        return <span key={oIdx} className={`fh-text-tag fh-tag-${color}`}>{text}</span>;
                      })}
                    </span>
                  );
                } else if (isObj(rawVal)) {
                  cell = extractText(rawVal);
                } else {
                  cell = rawVal == null ? '' : String(rawVal);
                }
                return (
                  <td key={colKey || cIdx} style={{ textAlign: align }}>
                    {cell}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SimplifiedParagraphView(props: {
  nodes: Record<string, unknown>[];
  ctx: CardRenderContext;
}): React.JSX.Element {
  return (
    <div className="fh-card-simplified-row">
      {props.nodes.map((node, idx) => {
        const tag = String(node.tag ?? '');
        if (tag === 'text') {
          return <span key={idx}>{String(node.text ?? '')}</span>;
        }
        if (tag === 'a') {
          const href = typeof node.href === 'string' ? node.href : '';
          const label = typeof node.text === 'string' && node.text ? node.text : href;
          return isSafeHttpUrl(href) ? (
            <a key={idx} className="fh-link" href={href} target="_blank" rel="noopener noreferrer nofollow">{label}</a>
          ) : <span key={idx}>{label}</span>;
        }
        if (tag === 'at') {
          return <span key={idx} className="fh-mention">@{String(node.user_name ?? 'unknown')}</span>;
        }
        if (tag === 'img' || tag === 'image') {
          const key = typeof node.image_key === 'string' ? node.image_key : typeof node.img_key === 'string' ? node.img_key : '';
          return key ? (
            <FeishuImageThumb
              key={idx}
              sessionId={props.ctx.sessionId}
              messageId={props.ctx.messageId}
              imageKey={key}
              compact
              onOpenLightbox={props.ctx.onOpenLightbox}
            />
          ) : null;
        }
        if (tag === 'button') {
          return <CardButtonView key={idx} element={node} />;
        }
        if (tag === 'select_static' || tag === 'multi_select_static' || tag === 'overflow') {
          return <CardSelectView key={idx} element={node} />;
        }
        return null;
      })}
    </div>
  );
}

function CardElementView(props: {
  element: Record<string, unknown>;
  ctx: CardRenderContext;
  depth?: number;
}): React.JSX.Element | null {
  const depth = props.depth ?? 0;
  if (depth > 10) return null;
  const el = props.element;
  const tag = String(el.tag ?? '');

  if (tag === 'markdown') {
    const content = typeof el.content === 'string' ? el.content : '';
    const textSize = typeof el.text_size === 'string' ? el.text_size : undefined;
    return <MarkdownBlock content={content} textSize={textSize} ctx={props.ctx} />;
  }

  if (tag === 'plain_text') {
    const content = extractText(el);
    if (!content) return null;
    const textSize = typeof el.text_size === 'string' ? el.text_size : undefined;
    const textColor = typeof el.text_color === 'string' ? el.text_color.toLowerCase() : undefined;
    return (
      <div className={`fh-card-plain${textSize === 'notation' ? ' is-notation' : ''}${textColor ? ` fh-font-${textColor}` : ''}`}>
        {content}
      </div>
    );
  }

  if (tag === 'div') {
    const textObj = isObj(el.text) ? el.text : undefined;
    const fields = Array.isArray(el.fields) ? el.fields.filter(isObj) : [];
    const extra = isObj(el.extra) ? el.extra : undefined;
    return (
      <div className="fh-card-div">
        <div className="fh-card-div-main">
          {textObj ? (
            textObj.tag === 'lark_md'
              ? <MarkdownBlock content={extractText(textObj)} ctx={props.ctx} />
              : <div className="fh-card-plain">{extractText(textObj)}</div>
          ) : null}
          {fields.length > 0 ? (
            <div className="fh-card-fields">
              {fields.map((field, idx) => {
                const fText = isObj(field.text) ? field.text : field;
                const isShort = field.is_short === true;
                return (
                  <div key={idx} className={`fh-card-field${isShort ? ' is-short' : ''}`}>
                    {fText.tag === 'lark_md'
                      ? <MarkdownBlock content={extractText(fText)} ctx={props.ctx} />
                      : <div className="fh-card-plain">{extractText(fText)}</div>}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
        {extra ? (
          <div className="fh-card-div-extra">
            <CardElementView element={extra} ctx={props.ctx} depth={depth + 1} />
          </div>
        ) : null}
      </div>
    );
  }

  if (tag === 'hr') {
    return <hr className="fh-card-hr" />;
  }

  if (tag === 'img' || tag === 'image') {
    const imgKey = typeof el.img_key === 'string' ? el.img_key : typeof el.image_key === 'string' ? el.image_key : '';
    const alt = extractText(el.alt) || extractText(el.title) || undefined;
    if (!imgKey) return null;
    return (
      <figure className="fh-card-img-wrap">
        <FeishuImageThumb
          sessionId={props.ctx.sessionId}
          messageId={props.ctx.messageId}
          imageKey={imgKey}
          alt={alt}
          onOpenLightbox={props.ctx.onOpenLightbox}
        />
        {extractText(el.title) ? <figcaption className="fh-card-img-cap">{extractText(el.title)}</figcaption> : null}
      </figure>
    );
  }

  if (tag === 'collapsible_panel') {
    return <CollapsiblePanelBlock element={el} ctx={props.ctx} depth={depth} />;
  }

  if (tag === 'table') {
    return <CardTableView element={el} ctx={props.ctx} />;
  }

  if (tag === 'column_set') {
    const cols = Array.isArray(el.columns) ? el.columns.filter(isObj) : [];
    if (cols.length === 0) return null;
    const isFlow = el.flex_mode === 'flow';
    return (
      <div className={`fh-card-columns${isFlow ? ' is-flow' : ''}`}>
        {cols.map((col, idx) => {
          const widthMode = typeof col.width === 'string' ? col.width : 'weighted';
          const weight = typeof col.weight === 'number' && col.weight > 0 ? col.weight : 1;
          const colStyle: React.CSSProperties = widthMode === 'auto'
            ? { flex: '0 0 auto' }
            : { flex: `${weight} 1 0`, minWidth: 0 };
          const items = Array.isArray(col.elements) ? col.elements.filter(isObj) : [];
          return (
            <div key={idx} className="fh-card-column" style={colStyle}>
              {items.map((child, cIdx) => (
                <CardElementView key={`c-${cIdx}`} element={child} ctx={props.ctx} depth={depth + 1} />
              ))}
            </div>
          );
        })}
      </div>
    );
  }

  if (tag === 'action') {
    const actions = Array.isArray(el.actions) ? el.actions.filter(isObj) : [];
    if (actions.length === 0) return null;
    return (
      <div className="fh-card-actions">
        {actions.map((act, idx) => (
          <CardElementView key={`a-${idx}`} element={act} ctx={props.ctx} depth={depth + 1} />
        ))}
      </div>
    );
  }

  if (tag === 'button') {
    return <CardButtonView element={el} />;
  }

  if (
    tag === 'select_static'
    || tag === 'multi_select_static'
    || tag === 'select_person'
    || tag === 'multi_select_person'
    || tag === 'overflow'
    || tag === 'date_picker'
    || tag === 'picker_time'
    || tag === 'picker_datetime'
  ) {
    return <CardSelectView element={el} />;
  }

  if (tag === 'input') {
    const label = extractText(el.label);
    const plainInput = el.input_type == null || el.input_type === 'text' || el.input_type === 'multiline_text';
    const value = plainInput && typeof el.default_value === 'string' ? el.default_value : '';
    const placeholder = extractText(el.placeholder);
    return (
      <div className="fh-card-input" title={t('sessions.history.readOnlyControl')}>
        {label ? <span className="fh-card-input-label">{label}</span> : null}
        <span className={`fh-card-input-box${value ? ' has-value' : ''}`}>{value || placeholder || '…'}</span>
      </div>
    );
  }

  if (tag === 'note') {
    const items = Array.isArray(el.elements) ? el.elements.filter(isObj) : [];
    if (items.length === 0) return null;
    return (
      <div className="fh-card-note">
        {items.map((item, idx) => {
          if (item.tag === 'img' || item.tag === 'image') {
            const key = typeof item.img_key === 'string' ? item.img_key : typeof item.image_key === 'string' ? item.image_key : '';
            return key ? (
              <FeishuImageThumb
                key={idx}
                sessionId={props.ctx.sessionId}
                messageId={props.ctx.messageId}
                imageKey={key}
                compact
                onOpenLightbox={props.ctx.onOpenLightbox}
              />
            ) : null;
          }
          if (item.tag === 'lark_md') {
            return <MarkdownBlock key={idx} content={extractText(item)} textSize="notation" ctx={props.ctx} />;
          }
          return <span key={idx}>{extractText(item)}</span>;
        })}
      </div>
    );
  }

  if (tag === 'form' || tag === 'interactive_container') {
    const items = Array.isArray(el.elements) ? el.elements.filter(isObj) : [];
    if (items.length === 0) return null;
    return (
      <div className={`fh-card-${tag === 'form' ? 'form' : 'container'}`}>
        {items.map((child, idx) => (
          <CardElementView key={`f-${idx}`} element={child} ctx={props.ctx} depth={depth + 1} />
        ))}
      </div>
    );
  }

  if (tag === 'person') {
    const uid = typeof el.user_id === 'string' ? el.user_id : 'user';
    return <span className="fh-mention">@{uid}</span>;
  }

  if (tag === 'person_list') {
    const persons = Array.isArray(el.persons) ? el.persons.filter(isObj) : [];
    return (
      <div className="fh-card-persons">
        {persons.map((p, i) => <span key={i} className="fh-mention">@{String(p.id ?? p.user_id ?? 'user')}</span>)}
      </div>
    );
  }

  if (tag === 'chart') {
    const spec = isObj(el.chart_spec) ? el.chart_spec : undefined;
    const title = spec ? extractText(spec.title) : '';
    return (
      <div className="fh-card-chart-placeholder">
        📊 {title || 'Chart'}
      </div>
    );
  }

  if (tag === 'simplified_paragraph') {
    const nodes = Array.isArray(el.nodes) ? el.nodes.filter(isObj) : [];
    if (nodes.length === 0) return null;
    return <SimplifiedParagraphView nodes={nodes} ctx={props.ctx} />;
  }

  return null;
}

export function FeishuCardRenderer(props: {
  sessionId: string;
  messageId: string;
  card?: HistoryCardData;
  fallbackText?: string;
  mentions?: readonly HistoryMention[];
  onOpenLightbox?: (img: LightboxImage) => void;
}): React.JSX.Element {
  const card = props.card;
  const locale = useDashboardLocale();
  const localized = (locale === 'en' && card?.localizedText?.en) || card?.localizedText?.default;
  const ctx: CardRenderContext = {
    sessionId: props.sessionId,
    messageId: props.messageId,
    mentions: props.mentions,
    onOpenLightbox: props.onOpenLightbox,
  };

  if (!card) {
    return (
      <div className="fh-card fh-card-tpl-default">
        <div className="fh-card-body">
          <MarkdownBlock content={props.fallbackText || '[卡片]'} ctx={ctx} />
        </div>
      </div>
    );
  }

  const header = localized?.title ? { ...card.header, title: localized.title } : card.header;
  const tpl = normalizeTemplate(header?.template);
  const hasElements = card.elements.length > 0;

  return (
    <div className={`fh-card fh-card-tpl-${tpl}`} data-card-schema={card.schema}>
      {header ? (
        <div className={`fh-card-header fh-card-header-${tpl}`}>
          <div className="fh-card-header-row">
            {header.title ? <div className="fh-card-title">{header.title}</div> : null}
            {header.textTags?.length ? (
              <div className="fh-card-header-tags">
                {header.textTags.map((tag, i) => (
                  <span key={i} className={`fh-text-tag fh-tag-${tag.color || 'blue'}`}>{tag.text}</span>
                ))}
              </div>
            ) : null}
          </div>
          {header.subtitle ? <div className="fh-card-subtitle">{header.subtitle}</div> : null}
        </div>
      ) : null}
      <div className="fh-card-body">
        {hasElements ? (
          card.elements.map((el, index) => (
            <CardElementView key={`el-${index}`} element={el} ctx={ctx} depth={0} />
          ))
        ) : localized ? (
          localized.blocks.map((block, index) => block.kind === 'plain'
            ? <div key={index} className="fh-card-plain">{block.text}</div>
            : <div key={index} className="fh-card-md fh-markdown"
                dangerouslySetInnerHTML={rawHtml(renderFeishuMarkdownHtml(block.text, { mentions: props.mentions }))} />)
        ) : card.fallbackText ? (
          <MarkdownBlock content={card.fallbackText} ctx={ctx} />
        ) : null}
      </div>
    </div>
  );
}
