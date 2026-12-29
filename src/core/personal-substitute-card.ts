import MarkdownIt from 'markdown-it';
import { repairCardStrongPunctuation } from '../im/lark/card-strong-punctuation.js';
import { buildTableFromTokens } from '../im/lark/table-style.js';
import { markdownLiteralRanges } from '../services/markdown-literal-ranges.js';
import type { OwnerSendSignatureParts } from './owner-send-signature.js';
import { literalOptions, sanitizePersonalAnswer, signedPersonalText } from './personal-substitute-sanitize.js';

type Markdown = { tag: 'markdown'; content: string; text_size?: 'notation' | 'heading-2' };
type Panel = {
  tag: 'collapsible_panel';
  expanded: false;
  background_color: 'grey-50';
  border: { color: string; corner_radius: string };
  header: { title: { tag: 'plain_text'; content: string } };
  elements: [Markdown];
};
type Table = NonNullable<ReturnType<typeof buildTableFromTokens>>;
type Element = Markdown | Panel | Table | { tag: 'hr' };
export type PersonalPayload = { msg_type: 'interactive' | 'post' | 'text'; content: string };

const md = new MarkdownIt({ html: true });
const detailTitle = /^(?:明细|详情|证据|过程|详细(?:排查|过程|证据|说明|步骤|分析|信息)|证据明细|排查(?:依据|过程|明细|详情)|原始日志|日志样本|变更明细|附录|Details|Evidence|Appendix)(?:[：:]\s*.*)?$/iu;
const reminderTitle = /^(?:结论|总结|(?:关键|重要|风险)?提醒|注意事项|风险|建议|下一步|Summary|Conclusion|Warning|Next steps)/iu;

function blocks(text: string) {
  // Only block positions are used. Keep the original Markdown bytes rather
  // than rendering or re-serializing the token stream.
  const tokens: ReturnType<typeof md.parse> = [];
  md.block.parse(text, md, {}, tokens);
  return tokens;
}

function mobileRows(table: Table, plain: boolean): string {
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

function render(text: string, mode: 'card' | 'post' | 'text', budget = { tables: 0 }): (Markdown | Table)[] {
  const lines = text.split('\n');
  const tokens = blocks(tableSource(text));
  const elements: (Markdown | Table)[] = [];
  const buf: string[] = [];
  const flush = () => {
    const value = buf.join('\n').replace(/^\n+|\n+$/g, '');
    if (value.trim()) elements.push(markdown(value));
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
  return render(text, mode).map(el => el.tag === 'markdown' ? el.content : mobileRows(el, mode === 'text')).join('\n\n');
}

type Boundary = { line: number; level: number; title?: string; reminder?: boolean };
const markdown = (content: string): Markdown => ({ tag: 'markdown', content });

function layout(text: string) {
  const lines = text.split('\n');
  const boundaries: Boundary[] = [];
  const budget = { tables: 0 };
  for (const token of blocks(text)) {
    if (token.level !== 0 || !token.map) continue;
    const [line] = token.map;
    if (token.type === 'html_block' && /^<!--\s*detail\s*-->$/i.test(lines[line].trim())) {
      lines[line] = '';
      boundaries.push({ line, level: 0, title: '展开查看详细说明' });
    } else if (token.type === 'heading_open' && /^#{1,3}$/.test(token.markup)) {
      const title = lines[line].trim().slice(token.markup.length).trim().replace(/\s+#+$/, '');
      boundaries.push({ line, level: token.markup.length,
        title: detailTitle.test(title) ? title : undefined, reminder: reminderTitle.test(title) });
    }
  }
  // Keep sibling sections and explicit warnings visible even after a detail
  // section. A leading title or a trailing marker alone cannot create a panel.
  const elements: Element[] = [];
  const section = (from: number, to: number) => lines.slice(from, to).join('\n').replace(/^\n+|\n+$/g, '');
  let start = 0;
  for (let i = 0; i < boundaries.length; i++) {
    const boundary = boundaries[i];
    if (!boundary.title) continue;
    let next = i + 1;
    while (next < boundaries.length && !boundaries[next].reminder
        && (boundary.level ? boundaries[next].level > boundary.level : !boundaries[next].title)) next++;
    const end = boundaries[next]?.line ?? lines.length;
    const details = section(boundary.line + 1, end);
    if (!details.trim()) continue;
    const summary = section(start, boundary.line);
    if (!elements.length && !summary.trim()) continue;
    if (summary.trim()) elements.push(...render(summary, 'card', budget));
    elements.push({
      tag: 'collapsible_panel', expanded: false, background_color: 'grey-50',
      border: { color: 'grey-100', corner_radius: '8px' },
      header: { title: { tag: 'plain_text', content: boundary.title } },
      elements: [markdown(personalFlatMarkdown(details, 'post'))],
    });
    start = end;
    i = next - 1;
  }
  const tail = section(start, lines.length);
  if (tail.trim()) elements.push(...render(tail, 'card', budget));
  return { elements, body: lines.join('\n') };
}

/** Yield whole candidates. The caller measures the escaped outer envelope
 * and validates the echo projection before committing a delivery attempt. */
export function* personalReplyPayloads(
  format: 'card' | 'post', answer: string | OwnerSendSignatureParts, signatureTemplate?: string, botName = 'bot',
): Generator<PersonalPayload> {
  const parts = typeof answer === 'string' ? sanitizePersonalAnswer(answer, signatureTemplate, [], botName) : answer;
  const signature = parts.signature;
  const { elements, body } = layout(repairCardStrongPunctuation(parts.body));
  if (format === 'card' && elements.length) {
    if (signature) {
      elements.push({ tag: 'hr' }, { ...markdown("<font color='grey'>" + signature + '</font>'), text_size: 'notation' });
    }
    const count = elements.reduce((n, el) => n + (el.tag === 'collapsible_panel' ? 3 : 1), 0);
    if (count <= 200) {
      yield { msg_type: 'interactive', content: JSON.stringify({
        schema: '2.0', config: { width_mode: 'fill' }, body: { elements },
      }) };
    }
  }
  const content = [];
  if (body.trim()) content.push([{ tag: 'md', text: personalFlatMarkdown(body, 'post') }]);
  if (signature) content.push([{ tag: 'md', text: signature.split('\n').map(line => '> ' + line).join('\n') }]);
  if (content.length) yield { msg_type: 'post', content: JSON.stringify({ zh_cn: { content } }) };
  yield { msg_type: 'text', content: JSON.stringify({ text: signedPersonalText({ body: personalFlatMarkdown(body, 'text'), signature }) }) };
}
