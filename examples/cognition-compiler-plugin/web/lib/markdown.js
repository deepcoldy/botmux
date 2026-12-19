// Pure-DOM safe Markdown renderer and Unified Diff renderer.
// Pure DOM nodes only, zero HTML string parsing, strict URL scheme allowlist.

import { copyText, el, isExternalHttpUrl, isSafeUrl } from './dom.js';

export function stripFrontmatter(md) {
  if (typeof md !== 'string') return '';
  const norm = md.replace(/\r\n/g, '\n');
  if (!norm.startsWith('---\n')) return norm;
  const endIdx = norm.indexOf('\n---\n', 4);
  if (endIdx === -1) {
    if (norm.endsWith('\n---')) return '';
    return norm;
  }
  return norm.slice(endIdx + 5).replace(/^\n+/, '');
}

export function resolveWikiRelativePath(currentPath, rawHref) {
  if (typeof rawHref !== 'string') return null;
  const trimmed = rawHref.trim();
  if (!trimmed || isExternalHttpUrl(trimmed)) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return null;
  if (trimmed.startsWith('//')) return null;

  const cleanHref = trimmed.split('#')[0].split('?')[0];
  if (!cleanHref) return null;

  const baseParts = String(currentPath || '')
    .split('/')
    .filter(Boolean);
  // Drop current file name to get directory
  if (baseParts.length > 0) baseParts.pop();

  const hrefParts = cleanHref.startsWith('/')
    ? cleanHref.slice(1).split('/')
    : [...baseParts, ...cleanHref.split('/')];

  const resolved = [];
  for (const part of hrefParts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (resolved.length > 0) resolved.pop();
      continue;
    }
    resolved.push(part);
  }
  return resolved.join('/');
}

/* ---------- Inline Markdown Parser (Pure DOM) ---------- */

const MAX_MARKDOWN_LINES = 5000;
const MAX_INLINE_LINE_LEN = 10_000;
const MAX_INLINE_TOKENS = 500;
const MAX_INLINE_DEPTH = 8;
const MAX_BLOCKQUOTE_DEPTH = 8;
const MAX_BRACKET_SCANS = 256;

// Bounded token patterns: disallow `[` inside link labels/targets so runs of unclosed `[` cannot backtrack quadratically.
const INLINE_TOKEN_FULL_RE =
  /(`[^`\n]{1,2048}`)|(\[\[([^\]|[\n]{1,512})(?:\|([^\]|\[\n]{1,512}))?\]\])|(\[([^\][\n]{1,512})\]\(([^)\s\n]{1,2048}(?:\s+"[^"\n]{0,256}")?)\))|(\*\*([^*\n]{1,2048})\*\*|(?<![A-Za-z0-9_])__([^_\n]{1,2048})__(?![A-Za-z0-9_]))|(~~([^~\n]{1,2048})~~)|(\*([^*\n]{1,2048})\*|(?<![A-Za-z0-9_])_([^_\n]{1,2048})_(?![A-Za-z0-9_]))/;
const INLINE_TOKEN_NO_LINK_RE =
  /(`[^`\n]{1,2048}`)|(\*\*([^*\n]{1,2048})\*\*|(?<![A-Za-z0-9_])__([^_\n]{1,2048})__(?![A-Za-z0-9_]))|(~~([^~\n]{1,2048})~~)|(\*([^*\n]{1,2048})\*|(?<![A-Za-z0-9_])_([^_\n]{1,2048})_(?![A-Za-z0-9_]))/;

function appendInline(parent, text, opts, depth = 0) {
  let remaining = String(text || '');
  if (!remaining) return;
  if (depth >= MAX_INLINE_DEPTH || remaining.length > MAX_INLINE_LINE_LEN) {
    parent.appendChild(document.createTextNode(remaining));
    return;
  }

  let openBrackets = 0;
  let closeBrackets = 0;
  for (let idx = 0; idx < remaining.length; idx += 1) {
    const ch = remaining.charCodeAt(idx);
    if (ch === 91) openBrackets += 1;
    else if (ch === 93) closeBrackets += 1;
    if (openBrackets - closeBrackets > MAX_BRACKET_SCANS && closeBrackets === 0) break;
  }
  const allowLinks = closeBrackets > 0 && openBrackets - closeBrackets <= MAX_BRACKET_SCANS;
  const tokenRe = allowLinks ? INLINE_TOKEN_FULL_RE : INLINE_TOKEN_NO_LINK_RE;
  let tokens = 0;

  while (remaining.length > 0) {
    if (tokens >= MAX_INLINE_TOKENS) {
      parent.appendChild(document.createTextNode(remaining));
      break;
    }
    const m = tokenRe.exec(remaining);
    if (!m) {
      parent.appendChild(document.createTextNode(remaining));
      break;
    }
    tokens += 1;

    if (m.index > 0) {
      parent.appendChild(document.createTextNode(remaining.slice(0, m.index)));
    }

    const codeHit = m[1];
    const wikiHit = allowLinks ? m[2] : undefined;
    const wikiTarget = allowLinks ? m[3] : undefined;
    const wikiLabel = allowLinks ? m[4] : undefined;
    const linkHit = allowLinks ? m[5] : undefined;
    const linkLabel = allowLinks ? m[6] : undefined;
    const linkUrl = allowLinks ? m[7] : undefined;
    const boldHit = allowLinks ? m[8] : m[2];
    const boldA = allowLinks ? m[9] : m[3];
    const boldB = allowLinks ? m[10] : m[4];
    const strikeHit = allowLinks ? m[11] : m[5];
    const strikeA = allowLinks ? m[12] : m[6];
    const emHit = allowLinks ? m[13] : m[7];
    const emA = allowLinks ? m[14] : m[8];
    const emB = allowLinks ? m[15] : m[9];

    if (codeHit) {
      // Inline code
      parent.appendChild(el('code', { text: codeHit.slice(1, -1) }));
    } else if (wikiHit) {
      // [[target|label]] wiki link
      const targetRaw = (wikiTarget || '').trim();
      const label = (wikiLabel || targetRaw).trim();
      const targetPath = targetRaw.endsWith('.md') ? targetRaw : `${targetRaw}.md`;
      const resolved = resolveWikiRelativePath(opts.currentPath, targetPath);
      if (resolved && typeof opts.onInternalLink === 'function') {
        parent.appendChild(
          el('a', {
            className: 'md-link-internal',
            href: `#memory?path=${encodeURIComponent(resolved)}`,
            text: label,
            on: {
              click: (ev) => {
                ev.preventDefault();
                opts.onInternalLink(resolved);
              },
            },
          })
        );
      } else {
        parent.appendChild(el('code', { text: label }));
      }
    } else if (linkHit) {
      // [label](href)
      const label = linkLabel || '';
      const rawUrl = (linkUrl || '').replace(/\s+"[^"]*"$/, '').trim();
      if (isExternalHttpUrl(rawUrl)) {
        const a = el('a', {
          href: rawUrl,
          target: '_blank',
          rel: 'noopener noreferrer',
        });
        appendInline(a, label, opts, depth + 1);
        parent.appendChild(a);
      } else if (isSafeUrl(rawUrl)) {
        const resolved = resolveWikiRelativePath(opts.currentPath, rawUrl);
        if (resolved && typeof opts.onInternalLink === 'function') {
          const a = el('a', {
            className: 'md-link-internal',
            href: `#memory?path=${encodeURIComponent(resolved)}`,
            on: {
              click: (ev) => {
                ev.preventDefault();
                opts.onInternalLink(resolved);
              },
            },
          });
          appendInline(a, label, opts, depth + 1);
          parent.appendChild(a);
        } else {
          parent.appendChild(document.createTextNode(label));
        }
      } else {
        // Blocked unsafe scheme (e.g. javascript:) -> render plain label text only
        parent.appendChild(document.createTextNode(label));
      }
    } else if (boldHit) {
      const strong = el('strong');
      appendInline(strong, boldA || boldB || '', opts, depth + 1);
      parent.appendChild(strong);
    } else if (strikeHit) {
      const del = el('del');
      appendInline(del, strikeA || '', opts, depth + 1);
      parent.appendChild(del);
    } else if (emHit) {
      const em = el('em');
      appendInline(em, emA || emB || '', opts, depth + 1);
      parent.appendChild(em);
    }

    remaining = remaining.slice(m.index + m[0].length);
  }
}

/* ---------- Block Markdown Parser (Pure DOM) ---------- */

function isTableSeparator(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = splitTableRow(trimmed);
  if (cells.length === 0) return false;
  return cells.every((c) => /^:?-{3,}:?$/.test(c.trim()));
}

function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((c) => c.trim());
}

export function renderMarkdown(markdownText, opts = {}, depth = 0) {
  const root = el('div', { className: 'md-prose' });
  const text = String(markdownText || '').replace(/\r\n/g, '\n');
  if (!text.trim()) {
    root.appendChild(el('p', { className: 'card-subtitle', text: '（文档为空）' }));
    return root;
  }

  const allLines = text.split('\n');
  const truncatedLines = allLines.length > MAX_MARKDOWN_LINES;
  const lines = truncatedLines ? allLines.slice(0, MAX_MARKDOWN_LINES) : allLines;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Skip blank lines
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = /^```([^\s`]*)\s*$/.exec(line.trim());
    if (fenceMatch) {
      const lang = fenceMatch[1] || 'text';
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const codeText = codeLines.join('\n');
      root.appendChild(
        el(
          'div',
          { className: 'md-code-block' },
          el(
            'div',
            { className: 'md-code-header' },
            el('span', { text: lang }),
            el('button', {
              type: 'button',
              className: 'btn btn--ghost btn--xs',
              text: '复制',
              on: { click: () => copyText(codeText, '代码已复制') },
            })
          ),
          el('pre', null, el('code', { text: codeText }))
        )
      );
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
      root.appendChild(el('hr'));
      i += 1;
      continue;
    }

    // Heading
    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const h = el(`h${level}`);
      appendInline(h, headingMatch[2], opts);
      root.appendChild(h);
      i += 1;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      const bq = el('blockquote');
      if (depth >= MAX_BLOCKQUOTE_DEPTH) {
        bq.appendChild(el('p', { text: quoteLines.join('\n') }));
      } else {
        const inner = renderMarkdown(quoteLines.join('\n'), opts, depth + 1);
        while (inner.firstChild) bq.appendChild(inner.firstChild);
      }
      root.appendChild(bq);
      continue;
    }

    // Table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const thead = el(
        'thead',
        null,
        el(
          'tr',
          null,
          headers.map((h) => {
            const th = el('th');
            appendInline(th, h, opts);
            return th;
          })
        )
      );
      const tbody = el(
        'tbody',
        null,
        rows.map((cells) =>
          el(
            'tr',
            null,
            headers.map((_, idx) => {
              const td = el('td');
              appendInline(td, cells[idx] || '', opts);
              return td;
            })
          )
        )
      );
      root.appendChild(el('div', { className: 'md-table-wrap' }, el('table', null, thead, tbody)));
      continue;
    }

    // Unordered or ordered list
    const ulMatch = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    const olMatch = /^(\s*)\d+[.)]\s+(.*)$/.exec(line);
    if (ulMatch || olMatch) {
      const isOrdered = Boolean(olMatch);
      const listEl = el(isOrdered ? 'ol' : 'ul');
      while (i < lines.length) {
        const cur = lines[i];
        const m = isOrdered ? /^(\s*)\d+[.)]\s+(.*)$/.exec(cur) : /^(\s*)[-*+]\s+(.*)$/.exec(cur);
        if (!m) break;
        const itemText = m[2];
        const li = el('li');
        const taskMatch = /^\[( |x|X)\]\s+(.*)$/.exec(itemText);
        if (taskMatch) {
          const checked = taskMatch[1].toLowerCase() === 'x';
          li.appendChild(
            el('input', {
              type: 'checkbox',
              checked,
              disabled: true,
              'aria-label': checked ? '已完成' : '未完成',
            })
          );
          li.appendChild(document.createTextNode(' '));
          appendInline(li, taskMatch[2], opts);
        } else {
          appendInline(li, itemText, opts);
        }
        listEl.appendChild(li);
        i += 1;
      }
      root.appendChild(listEl);
      continue;
    }

    // Paragraph
    const paraLines = [line];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^```/.test(lines[i].trim()) &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]) &&
      !/^\s*(?:[-*_]\s*){3,}$/.test(lines[i]) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    const p = el('p');
    appendInline(p, paraLines.join(' '), opts);
    root.appendChild(p);
  }

  if (truncatedLines) {
    root.appendChild(
      el('p', {
        className: 'card-subtitle',
        text: `（文档超过 ${MAX_MARKDOWN_LINES} 行，已截断显示）`,
      })
    );
  }

  return root;
}

/* ---------- Unified Diff Renderer (Pure DOM) ---------- */

export function renderDiff(diffText) {
  const raw = String(diffText || '').replace(/\r\n/g, '\n');
  if (!raw.trim()) {
    return el(
      'div',
      { className: 'diff-viewer' },
      el('div', { className: 'card-body card-subtitle', text: '（无差异内容）' })
    );
  }

  const lines = raw.split('\n');
  const tbody = el('tbody');
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const line of lines) {
    if (line.startsWith('@@')) {
      const m = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/.exec(line);
      if (m) {
        oldLine = Number(m[1]);
        newLine = Number(m[2]);
      }
      inHunk = true;
      tbody.appendChild(
        el(
          'tr',
          { className: 'diff-row--hunk' },
          el('td', { className: 'diff-line-num', text: '…' }),
          el('td', { className: 'diff-line-num', text: '…' }),
          el('td', { className: 'diff-line-sign', text: '@' }),
          el('td', { className: 'diff-line-code', text: line })
        )
      );
      continue;
    }

    if (
      line.startsWith('diff --git ') ||
      line.startsWith('index ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ') ||
      line.startsWith('new file ') ||
      line.startsWith('deleted file ') ||
      line.startsWith('rename ')
    ) {
      inHunk = false;
      tbody.appendChild(
        el(
          'tr',
          { className: 'diff-row--meta' },
          el('td', { className: 'diff-line-num', text: '' }),
          el('td', { className: 'diff-line-num', text: '' }),
          el('td', { className: 'diff-line-sign', text: '' }),
          el('td', { className: 'diff-line-code', text: line })
        )
      );
      continue;
    }

    if (inHunk && line.startsWith('+')) {
      const n = newLine;
      newLine += 1;
      tbody.appendChild(
        el(
          'tr',
          { className: 'diff-row--add' },
          el('td', { className: 'diff-line-num', text: '' }),
          el('td', { className: 'diff-line-num', text: String(n) }),
          el('td', { className: 'diff-line-sign', text: '+' }),
          el('td', { className: 'diff-line-code', text: line.slice(1) })
        )
      );
      continue;
    }

    if (inHunk && line.startsWith('-')) {
      const o = oldLine;
      oldLine += 1;
      tbody.appendChild(
        el(
          'tr',
          { className: 'diff-row--del' },
          el('td', { className: 'diff-line-num', text: String(o) }),
          el('td', { className: 'diff-line-num', text: '' }),
          el('td', { className: 'diff-line-sign', text: '-' }),
          el('td', { className: 'diff-line-code', text: line.slice(1) })
        )
      );
      continue;
    }

    if (inHunk && line.startsWith('\\')) {
      tbody.appendChild(
        el(
          'tr',
          { className: 'diff-row--meta' },
          el('td', { className: 'diff-line-num', text: '' }),
          el('td', { className: 'diff-line-num', text: '' }),
          el('td', { className: 'diff-line-sign', text: '\\' }),
          el('td', { className: 'diff-line-code', text: line })
        )
      );
      continue;
    }

    const oStr = inHunk ? String(oldLine) : '';
    const nStr = inHunk ? String(newLine) : '';
    if (inHunk) {
      oldLine += 1;
      newLine += 1;
    }
    tbody.appendChild(
      el(
        'tr',
        null,
        el('td', { className: 'diff-line-num', text: oStr }),
        el('td', { className: 'diff-line-num', text: nStr }),
        el('td', { className: 'diff-line-sign', text: ' ' }),
        el('td', { className: 'diff-line-code', text: inHunk && line.startsWith(' ') ? line.slice(1) : line })
      )
    );
  }

  return el(
    'div',
    { className: 'diff-viewer' },
    el('div', { className: 'diff-scroll' }, el('table', { className: 'diff-table' }, tbody))
  );
}
