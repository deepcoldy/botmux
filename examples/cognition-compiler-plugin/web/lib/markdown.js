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

function appendInline(parent, text, opts) {
  let remaining = String(text || '');
  // Match order: code span, wiki link [[...]], markdown link [...](...), bold, strike, italic.
  // GFM intraword underscore rule: `_..._` and `__...__` only match when not adjacent to [A-Za-z0-9_].
  const tokenRe =
    /(`[^`\n]+`)|(\[\[([^\]|]+)(?:\|([^\]]+))?\]\])|(\[([^\]]+)\]\(([^)\s]+(?:\s+"[^"]*")?)\))|(\*\*([^*\n]+)\*\*|(?<![A-Za-z0-9_])__([^_\n]+)__(?![A-Za-z0-9_]))|(~~([^~\n]+)~~)|(\*([^*\n]+)\*|(?<![A-Za-z0-9_])_([^_\n]+)_(?![A-Za-z0-9_]))/;

  while (remaining.length > 0) {
    const m = tokenRe.exec(remaining);
    if (!m) {
      parent.appendChild(document.createTextNode(remaining));
      break;
    }

    if (m.index > 0) {
      parent.appendChild(document.createTextNode(remaining.slice(0, m.index)));
    }

    if (m[1]) {
      // Inline code
      parent.appendChild(el('code', { text: m[1].slice(1, -1) }));
    } else if (m[2]) {
      // [[target|label]] wiki link
      const targetRaw = (m[3] || '').trim();
      const label = (m[4] || targetRaw).trim();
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
    } else if (m[5]) {
      // [label](href)
      const label = m[6] || '';
      const rawUrl = (m[7] || '').replace(/\s+"[^"]*"$/, '').trim();
      if (isExternalHttpUrl(rawUrl)) {
        const a = el('a', {
          href: rawUrl,
          target: '_blank',
          rel: 'noopener noreferrer',
        });
        appendInline(a, label, opts);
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
          appendInline(a, label, opts);
          parent.appendChild(a);
        } else {
          parent.appendChild(document.createTextNode(label));
        }
      } else {
        // Blocked unsafe scheme (e.g. javascript:) -> render plain label text only
        parent.appendChild(document.createTextNode(label));
      }
    } else if (m[8]) {
      const strong = el('strong');
      appendInline(strong, m[9] || m[10] || '', opts);
      parent.appendChild(strong);
    } else if (m[11]) {
      const del = el('del');
      appendInline(del, m[12] || '', opts);
      parent.appendChild(del);
    } else if (m[13]) {
      const em = el('em');
      appendInline(em, m[14] || m[15] || '', opts);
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

export function renderMarkdown(markdownText, opts = {}) {
  const root = el('div', { className: 'md-prose' });
  const text = String(markdownText || '').replace(/\r\n/g, '\n');
  if (!text.trim()) {
    root.appendChild(el('p', { className: 'card-subtitle', text: '（文档为空）' }));
    return root;
  }

  const lines = text.split('\n');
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
      const inner = renderMarkdown(quoteLines.join('\n'), opts);
      while (inner.firstChild) bq.appendChild(inner.firstChild);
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
