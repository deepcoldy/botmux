import { repairCardStrongPunctuation } from '../im/lark/card-strong-punctuation.js';
import type { OwnerSendSignatureParts } from './owner-send-signature.js';
import { sanitizePersonalAnswer, signedPersonalText } from './personal-substitute-sanitize.js';
import {
  personalFlatMarkdown,
  personalMarkdownBlocks,
  renderPersonalMarkdown,
  type PersonalFlatMarkdownNode,
  type PersonalFlatTable,
} from './personal-flat-markdown.js';
import { buildOwnerMarkdownPostPayload } from './owner-send-markdown-post.js';

export { personalFlatMarkdown } from './personal-flat-markdown.js';

type Markdown = PersonalFlatMarkdownNode;
type Panel = {
  tag: 'collapsible_panel';
  expanded: false;
  background_color: 'grey-50';
  border: { color: string; corner_radius: string };
  header: { title: { tag: 'plain_text'; content: string } };
  elements: [Markdown];
};
type Table = PersonalFlatTable;
type Element = Markdown | Panel | Table | { tag: 'hr' };
export type PersonalPayload = { msg_type: 'interactive' | 'post' | 'text'; content: string };

const detailTitle = /^(?:明细|详情|证据|过程|详细(?:排查|过程|证据|说明|步骤|分析|信息)|证据明细|排查(?:依据|过程|明细|详情)|原始日志|日志样本|变更明细|附录|Details|Evidence|Appendix)(?:[：:]\s*.*)?$/iu;
const reminderTitle = /^(?:结论|总结|(?:关键|重要|风险)?提醒|注意事项|风险|建议|下一步|Summary|Conclusion|Warning|Next steps)/iu;

type Boundary = { line: number; level: number; title?: string; reminder?: boolean };
const markdown = (content: string): Markdown => ({ tag: 'markdown', content });

function layout(text: string) {
  const lines = text.split('\n');
  const boundaries: Boundary[] = [];
  const budget = { tables: 0 };
  for (const token of personalMarkdownBlocks(text)) {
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
    if (summary.trim()) elements.push(...renderPersonalMarkdown(summary, 'card', budget));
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
  if (tail.trim()) elements.push(...renderPersonalMarkdown(tail, 'card', budget));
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
  const post = buildOwnerMarkdownPostPayload({ body, signature });
  if (post.msg_type === 'post') yield post;
  yield { msg_type: 'text', content: JSON.stringify({ text: signedPersonalText({ body: personalFlatMarkdown(body, 'text'), signature }) }) };
}
