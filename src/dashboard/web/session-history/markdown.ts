/**
 * XSS-safe Markdown renderer for Feishu interactive cards and `post` markdown
 * elements. Built on `markdown-it` with raw HTML disabled, strict URL scheme
 * allowlisting, and first-class inline rules for Feishu `<at>`, `<text_tag>`,
 * and `<font>` syntax (single-pass tokenization: immune to placeholder
 * amplification, attribute breakout, and code-block injection).
 */

import MarkdownIt from 'markdown-it';
import { escapeHtml, t } from '../ui.js';
import { isSafeHttpUrl, mediaProxyUrl, type HistoryMention } from './types.js';

const ALLOWED_FONT_COLORS = new Set([
  'grey', 'gray', 'red', 'green', 'blue', 'orange', 'yellow',
  'purple', 'violet', 'indigo', 'turquoise', 'wathet', 'carmine',
  'neutral', 'default',
]);

const ALLOWED_TAG_COLORS = new Set([
  'blue', 'wathet', 'turquoise', 'green', 'yellow', 'orange',
  'red', 'carmine', 'violet', 'purple', 'indigo', 'grey', 'gray', 'neutral',
]);

const IMG_KEY_RE = /^img_v[0-9]_[A-Za-z0-9_-]{8,128}$/;
const INLINE_AT_RE = /^<at\b([^>]*?)(?:\/>|>((?:(?!<at\b)[\s\S])*?)<\/at>)/i;
const INLINE_TEXT_TAG_RE = /^<text_tag\b([^>]*)>([\s\S]*?)<\/text_tag>/i;
const INLINE_FONT_RE = /^<font\b([^>]*)>([\s\S]*?)<\/font>/i;
const MAX_FONT_NEST_DEPTH = 4;

interface MarkdownRenderContext {
  sessionId?: string;
  messageId?: string;
  mentions?: readonly HistoryMention[];
  mentionById?: ReadonlyMap<string, string>;
  fontDepth?: number;
  copyFences?: boolean;
}

function sanitizeColorToken(raw: string, allowlist: ReadonlySet<string>): string {
  const normalized = raw.trim().toLowerCase().replace(/-\d+$/, '');
  if (normalized === 'gray') return 'grey';
  return allowlist.has(normalized) ? normalized : 'default';
}

const cardMd = new MarkdownIt({ html: false, linkify: true, breaks: true });
cardMd.validateLink = (url: string) => isSafeHttpUrl(url) || IMG_KEY_RE.test(url.trim());

cardMd.inline.ruler.before('html_inline', 'fh_tags', (state, silent) => {
  if (state.src.charCodeAt(state.pos) !== 0x3c /* < */) return false;
  const tail = state.src.slice(state.pos);

  // 1. <at id="..."></at> or <at id=all/>
  const atMatch = INLINE_AT_RE.exec(tail);
  if (atMatch) {
    if (!silent) {
      const attrs = atMatch[1] || '';
      const inner = (atMatch[2] ?? '').trim();
      const idMatch = attrs.match(/\b(?:id|user_id)=["']?([^"'\s>]+)["']?/i);
      const nameMatch = attrs.match(/\bname=["']([^"']+)["']?/i);
      const id = idMatch?.[1] ?? '';
      const isAll = id.toLowerCase() === 'all';
      const env = state.env as MarkdownRenderContext | undefined;
      const resolvedName = id ? env?.mentionById?.get(id) : undefined;
      const label = isAll
        ? '@所有人'
        : `@${resolvedName || inner || nameMatch?.[1]?.trim() || id || 'user'}`;
      const token = state.push('fh_at', 'span', 0);
      token.meta = { label, isAll };
    }
    state.pos += atMatch[0].length;
    return true;
  }

  // 2. <text_tag color='blue'>Label</text_tag>
  const tagMatch = INLINE_TEXT_TAG_RE.exec(tail);
  if (tagMatch) {
    if (!silent) {
      const attrs = tagMatch[1] || '';
      const inner = (tagMatch[2] ?? '').trim();
      const colorMatch = attrs.match(/\bcolor=["']?([^"'\s>]+)["']?/i);
      const color = sanitizeColorToken(colorMatch?.[1] ?? 'blue', ALLOWED_TAG_COLORS);
      const token = state.push('fh_text_tag', 'span', 0);
      token.meta = { color, text: inner };
    }
    state.pos += tagMatch[0].length;
    return true;
  }

  // 3. <font color='grey'>...</font> (recursively tokenizes inner inline markdown & tags)
  const fontMatch = INLINE_FONT_RE.exec(tail);
  if (fontMatch) {
    const env = (state.env as MarkdownRenderContext | undefined) ?? {};
    const depth = env.fontDepth ?? 0;
    if (depth >= MAX_FONT_NEST_DEPTH) return false;
    if (!silent) {
      const attrs = fontMatch[1] || '';
      const inner = fontMatch[2] ?? '';
      const colorMatch = attrs.match(/\bcolor=["']?([^"'\s>]+)["']?/i);
      const color = sanitizeColorToken(colorMatch?.[1] ?? 'default', ALLOWED_FONT_COLORS);
      const open = state.push('fh_font_open', 'span', 1);
      open.meta = { color };
      const innerTokens: ReturnType<typeof state.md.parseInline> = [];
      state.md.inline.parse(inner, state.md, { ...env, fontDepth: depth + 1 }, innerTokens);
      for (const tok of innerTokens) state.tokens.push(tok);
      state.push('fh_font_close', 'span', -1);
    }
    state.pos += fontMatch[0].length;
    return true;
  }

  return false;
});

cardMd.renderer.rules.fh_at = (tokens, idx) => {
  const { label, isAll } = (tokens[idx]!.meta ?? {}) as { label?: string; isAll?: boolean };
  return `<span class="fh-mention${isAll ? ' fh-mention-all' : ''}">${escapeHtml(label ?? '@user')}</span>`;
};

cardMd.renderer.rules.fh_text_tag = (tokens, idx) => {
  const { color, text } = (tokens[idx]!.meta ?? {}) as { color?: string; text?: string };
  return `<span class="fh-text-tag fh-tag-${escapeHtml(color ?? 'blue')}">${escapeHtml(text ?? '')}</span>`;
};

cardMd.renderer.rules.fh_font_open = (tokens, idx) => {
  const { color } = (tokens[idx]!.meta ?? {}) as { color?: string };
  return `<span class="fh-font fh-font-${escapeHtml(color ?? 'default')}">`;
};

cardMd.renderer.rules.fh_font_close = () => '</span>';

const defaultLinkOpen = cardMd.renderer.rules.link_open;
cardMd.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  tokens[idx]!.attrSet('target', '_blank');
  tokens[idx]!.attrSet('rel', 'noopener noreferrer nofollow');
  return defaultLinkOpen ? defaultLinkOpen(tokens, idx, options, env, self) : self.renderToken(tokens, idx, options);
};

cardMd.renderer.rules.image = (tokens, idx, _options, env: MarkdownRenderContext | undefined) => {
  const token = tokens[idx]!;
  const alt = token.children?.reduce((acc, child) => acc + (child.content ?? ''), '') ?? '';
  const src = (token.attrGet('src') ?? '').trim();
  if (IMG_KEY_RE.test(src) && env?.sessionId && env?.messageId) {
    const proxied = mediaProxyUrl(env.sessionId, env.messageId, src, 'image');
    const safeAlt = escapeHtml(alt.trim() || 'image');
    return `<img class="fh-md-img" src="${escapeHtml(proxied)}" alt="${safeAlt}" loading="lazy" decoding="async" data-fh-lightbox-src="${escapeHtml(proxied)}" data-fh-lightbox-alt="${safeAlt}" />`;
  }
  const label = escapeHtml(alt.trim() || 'image');
  if (isSafeHttpUrl(src)) {
    return `<span class="fh-md-img-link"><a href="${escapeHtml(src)}" target="_blank" rel="noopener noreferrer nofollow">[${label}]</a></span>`;
  }
  return `<span class="fh-md-img-placeholder">[${label}]</span>`;
};

const renderFence = cardMd.renderer.rules.fence!;
cardMd.renderer.rules.fence = (tokens, idx, options, env: MarkdownRenderContext | undefined, self) => {
  const pre = renderFence(tokens, idx, options, env, self);
  if (!env?.copyFences) return pre;
  const language = tokens[idx]!.info.trim().split(/\s+/)[0] || 'code';
  return `<div class="fh-code-block"><div class="fh-code-head"><span class="fh-code-lang">${escapeHtml(language)}</span>`
    + `<button type="button" class="fh-code-copy" data-fh-copy-fence>${escapeHtml(t('sessions.history.copyCode'))}</button></div>${pre}</div>`;
};

const defaultTableOpen = cardMd.renderer.rules.table_open;
cardMd.renderer.rules.table_open = (tokens, idx, options, env, self) => {
  const inner = defaultTableOpen ? defaultTableOpen(tokens, idx, options, env, self) : self.renderToken(tokens, idx, options);
  return `<div class="fh-md-table-wrap">${inner}`;
};
const defaultTableClose = cardMd.renderer.rules.table_close;
cardMd.renderer.rules.table_close = (tokens, idx, options, env, self) => {
  const inner = defaultTableClose ? defaultTableClose(tokens, idx, options, env, self) : self.renderToken(tokens, idx, options);
  return `${inner}</div>`;
};

export function renderFeishuMarkdownHtml(source: string, ctx: MarkdownRenderContext = {}): string {
  const raw = String(source ?? '').replace(/​+/g, '');
  if (!raw.trim()) return '';

  const mentionById = new Map<string, string>();
  for (const m of ctx.mentions ?? []) {
    if (!m.name) continue;
    for (const id of [m.id, m.openId, m.appId, m.userId, m.unionId]) {
      if (id) mentionById.set(id, m.name);
    }
  }

  try {
    const html = cardMd.render(raw, { ...ctx, mentionById, fontDepth: 0 }).trim();
    return html || `<p>${escapeHtml(raw)}</p>`;
  } catch {
    return `<p>${escapeHtml(raw)}</p>`;
  }
}
