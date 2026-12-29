import MarkdownIt from 'markdown-it';
import { buildTableFromTokens } from '../im/lark/table-style.js';
import { markdownLiteralRanges } from '../services/markdown-literal-ranges.js';
import { literalOptions } from './personal-substitute-sanitize.js';

export type PersonalFlatMarkdownNode = { tag: 'markdown'; content: string; text_size?: 'notation' | 'heading-2' };
export type PersonalFlatTable = NonNullable<ReturnType<typeof buildTableFromTokens>>;
export type PersonalFlatElement = PersonalFlatMarkdownNode | PersonalFlatTable;

const md = new MarkdownIt({ html: true });

export function personalMarkdownBlocks(text: string) {
  // Only block positions are used. Keep the original Markdown bytes rather
  // than rendering or re-serializing the token stream.
  const tokens: ReturnType<typeof md.parse> = [];
  md.block.parse(text, md, {}, tokens);
  return tokens;
}

function mobileRows(table: PersonalFlatTable, plain: boolean): string {
  const labels = table.columns.map((col, i) => {
    const name = col.display_name.trim() || '列 ' + (i + 1);
    return plain || name.startsWith('**') ? name : '**' + name + '**';
  });
  if (!table.rows.length) return labels.join(' · ');
  return table.rows.map((row, index) => (index + 1) + '. ' + table.columns.map((col, j) =>
    labels[j] + '：' + row[col.name]).join(' · ')).join('\n');
}

// markdown-it splits table cells before parsing inline code. Escape only
// parser-view pipes within code spans, preserving any authored backslash.
function tableSource(text: string): string {
  if (!text.includes('|') || !text.includes('`')) return text;
  let out = '', from = 0;
  for (const { start, end } of markdownLiteralRanges(text, literalOptions)) {
    out += text.slice(from, start) + text.slice(start, end).replace(/\|/g, '\\|');
    from = end;
  }
  return out + text.slice(from);
}

export function renderPersonalMarkdown(
  text: string,
  mode: 'card' | 'post' | 'text',
  budget = { tables: 0 },
): PersonalFlatElement[] {
  const lines = text.split('\n');
  const tokens = personalMarkdownBlocks(tableSource(text));
  const elements: PersonalFlatElement[] = [];
  const buf: string[] = [];
  const flush = () => {
    const value = buf.join('\n').replace(/^\n+|\n+$/g, '');
    if (value.trim()) elements.push({ tag: 'markdown', content: value });
    buf.length = 0;
  };
  let from = 0;
  const copyTo = (end: number) => {
    for (let line = from; line < end; line++) buf.push(lines[line]);
  };
  // Insert a paragraph break only if the source didn't already supply it.
  const paragraph = (value: string, end: number) => {
    if (buf.at(-1)) buf.push('');
    buf.push(value);
    if (lines[end]) buf.push('');
  };
  const plain = mode === 'text';
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token.map || token.map[0] < from) continue;
    const [start, end] = token.map;
    if (token.type === 'heading_open' && /^#{1,6}$/.test(token.markup)) {
      copyTo(start);
      const mark = lines[start].indexOf(token.markup);
      const indent = token.level ? lines[start].slice(0, mark) : '';
      const title = lines[start].slice(mark + token.markup.length).trim().replace(/\s+#+$/, '');
      if (title && mode === 'card' && token.level === 0 && token.markup.length <= 2) {
        flush();
        elements.push({ tag: 'markdown', content: title, text_size: 'heading-2' });
      } else if (title) {
        paragraph(indent + (plain || /^\*\*.*\*\*$/.test(title) ? title : '**' + title + '**'), end);
      }
    } else if (token.type === 'table_open') {
      let close = i + 1;
      while (close < tokens.length && tokens[close].type !== 'table_close') close++;
      const table = buildTableFromTokens(tokens.slice(i, close + 1));
      if (!table) continue;
      i = close;
      copyTo(start);
      if (mode === 'card' && token.level === 0 && ++budget.tables <= 4 && table.columns.length <= 4
          && table.rows.length > 0 && table.rows.length <= 10) {
        flush();
        elements.push(table);
      } else {
        paragraph(mobileRows(table, plain), end);
      }
    } else continue;
    from = end;
  }
  copyTo(lines.length);
  flush();
  return elements;
}

export function personalFlatMarkdown(text: string, mode: 'text' | 'post'): string {
  return renderPersonalMarkdown(text, mode).map(el => el.tag === 'markdown'
    ? el.content
    : mobileRows(el, mode === 'text')).join('\n\n');
}
