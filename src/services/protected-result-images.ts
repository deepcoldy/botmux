import MarkdownIt from 'markdown-it';
import type Token from 'markdown-it/lib/token.mjs';
import StateInline from 'markdown-it/lib/rules_inline/state_inline.mjs';

const md = new MarkdownIt({ html: false, linkify: false });
md.validateLink = () => true;
const image = new MarkdownIt(); image.inline.ruler.enableOnly('image');
const link = new MarkdownIt(); link.inline.ruler.enableOnly('link');
const parseImage = image.inline.ruler.getRules('')[0];
const parseLink = link.inline.ruler.getRules('')[0];

/** Place only already-custodied images. A filename is an attachment reference,
 * never permission to read the filesystem or fetch an external URL. Reuse the
 * renderer's ordinary img:N placement contract; unmatched images still append. */
export function placeProtectedResultImages(input: string, imageNames: readonly string[]): string {
  if (!imageNames.length || !input.includes('[')) return input;
  let prefix = 'bmxattachmentmarker'; while (input.includes(prefix)) prefix += 'x';
  const offsets: number[] = [];
  const marked = input.replace(/\\.|!\[|\[/gs, (match, offset: number) => {
    if (match !== '[' && match !== '![') return match;
    if (match === '[' && (input[offset - 1] === ']' || /^\[[^\]\n]+\]:/.test(input.slice(offset)))) return match;
    return `${prefix}${offsets.push(offset) - 1}x${match}`;
  });
  const marker = new RegExp(`${prefix}(\\d+)x$`), positions = new Set<number>();
  const visit = (tokens: Token[]) => {
    tokens.forEach((token, index) => {
      if (token.type === 'image' || token.type === 'link_open') {
        const found = tokens[index - 1]?.content.match(marker);
        if (found) positions.add(offsets[Number(found[1])]);
      }
      if (token.children) visit(token.children);
    });
  };
  visit(md.parse(marked, {}));
  const env: Record<string, unknown> = {}; md.parse(input, env);
  const parts: string[] = []; let cursor = 0;
  for (const start of [...positions].sort((a, b) => a - b)) {
    if (start < cursor) continue;
    const state = new StateInline(input, md, env, []); state.pos = start;
    const isImage = input.startsWith('![', start);
    if (!(isImage ? parseImage : parseLink)(state, false)) continue;
    const token = state.tokens.find(t => t.type === (isImage ? 'image' : 'link_open'));
    let source = token?.attrGet(isImage ? 'src' : 'href');
    if (!source || /^(?:https?:|\/\/|data:|img:|img_v)/i.test(source)) continue;
    try { source = decodeURIComponent(source).replace(/^(?:file:\/\/|sandbox:)/i, ''); } catch { continue; }
    if (/^[a-z][a-z\d+.-]*:/i.test(source)) continue;
    const name = source.split(/[\\/]/).at(-1);
    const index = imageNames.indexOf(name ?? '');
    if (index < 0 || imageNames.lastIndexOf(name!) !== index) continue;
    const labelStart = start + (isImage ? 2 : 1), labelEnd = md.helpers.parseLinkLabel(state, labelStart - 1, true);
    if (labelEnd < 0) continue;
    parts.push(input.slice(cursor, start), `![${input.slice(labelStart, labelEnd)}](img:${index})`);
    cursor = state.pos;
  }
  return parts.join('') + input.slice(cursor);
}
