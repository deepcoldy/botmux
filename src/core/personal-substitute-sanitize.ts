import { markdownLiteralRanges } from '../services/markdown-literal-ranges.js';
import { normalizeOwnerSendSignature, type OwnerSendSignatureParts } from './owner-send-signature.js';

export const literalOptions = { includeOpenFences: true, multiline: true };

function staticMarkdown(text: string): string {
  return text
    .replace(/<\/?(?:button|action|callback|interactive(?:_container)?|form(?:_container)?|input|select(?:_\w+)?|multi_select_\w+|checker|picker_\w+|date_picker|overflow|img(?:_combination)?|image|picture|iframe|a)\b[^<>]*>/gi, '')
    .replace(/!\[/g, '[')
    .replace(/\]\(\s*<?(?:javascript|data|file|vbscript|lark|feishu):[^)\n]*\)/gi, ']');
}

// Only decoration at the very beginning is disposable. Do not rewrite quotes,
// examples in the middle of the answer or a user's ordinary bracketed title.
const prefix = /^\s*(?:【代(?!码)[^【】\r\n]{0,48}回复】|\[代(?!码)[^[\]\r\n]{0,48}回复\])\s*[：:]?\s*/u;
const decoration = /<at\b([^<>]*)>([^<>]*)<\/at\s*>|<\/?at\b[^<>]*>|(?<![\w])o[ucm]_[\w-]+/giu;
const internalId = /(?<![\w])o[ucm]_[\w-]+/g;

function cleanProse(text: string, opening: boolean, identities: readonly string[]): string {
  let value = staticMarkdown(text)
    .replace(/<\u200b(?=\/?at\b)/gi, '<')
    .replace(/&lt;(\/?at\b[^<>]*?)&gt;/gi, '<$1>');
  if (opening) value = value.replace(prefix, '');
  let cursor = 0, out = '';
  for (const match of value.matchAll(decoration)) {
    out += value.slice(cursor, match.index);
    cursor = match.index + match[0].length;
    const id = /\b(?:id|user_id|open_id|union_id)\s*=\s*["']?([\w-]+)/i.exec(match[1] ?? '')?.[1];
    const display = match[2]?.replace(internalId, '').trim();
    // Test the surviving prefix, so several adjacent empty/self tags still
    // count as leading decoration. Named mentions in prose keep their label.
    if (display && !(opening && id && identities.includes(id) && !out.trim())) {
      out += display;
      continue;
    }
    const right = cursor;
    while (value[cursor] === ' ' || value[cursor] === '\t') cursor++;
    const space = right !== cursor || /[ \t]$/.test(out);
    if (space) {
      out = out.replace(/[ \t]+$/, '');
      if (out && cursor < value.length && !out.endsWith('\n') && !/[\n，。！？、；：,.!?]/u.test(value[cursor])) out += ' ';
    }
  }
  return out + value.slice(cursor);
}

function visible(raw: string, identities: readonly string[], botName?: string): string {
  const text = raw.replace(/\r\n?/g, '\n');
  const hidden: string[] = [];
  let output = '', offset = 0;
  const prose = (chunk: string) => {
    let value = '', cursor = 0;
    for (const tag of chunk.matchAll(/<(\/?)(think|thinking|analysis|reasoning|tool_call|tool_result|tool_use|tool_output|script)\b[^<>]*>/gi)) {
      if (!hidden.length) value += chunk.slice(cursor, tag.index);
      cursor = tag.index + tag[0].length;
      const name = tag[2].toLowerCase();
      if (!tag[1] && !tag[0].endsWith('/>')) hidden.push(name);
      else if (tag[1] && hidden.at(-1) === name) hidden.pop();
    }
    if (!hidden.length) value += chunk.slice(cursor);
    if (botName) value = value.replaceAll('@{{bot}}', () => '@' + botName);
    output += cleanProse(value, !output, identities);
  };
  for (const { start, end } of markdownLiteralRanges(text, literalOptions)) {
    prose(text.slice(offset, start));
    if (!hidden.length) output += text.slice(start, end);
    offset = end;
  }
  prose(text.slice(offset));
  return output;
}

/** All personal message formats share one prose-only trust boundary. A line
 * inside an unfinished fence is never a signature, even at end-of-input. */
export function sanitizePersonalAnswer(
  answer: string, template?: string, identities: readonly string[] = [], botName?: string,
): OwnerSendSignatureParts {
  const signature = normalizeOwnerSendSignature(visible(template ?? '', [], botName));
  let body = visible(answer, identities, botName);
  if (signature) {
    const forms = [signature, signature.split('\n').map(line => '> ' + line).join('\n'),
      "<font color='grey'>" + signature + '</font>'];
    // Only complete signature lines are decorations. Match across lines for
    // a multiline template, skipping any match that overlaps a code range.
    const literals = markdownLiteralRanges(body, literalOptions);
    const pattern = forms.map(form => form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    let literal = 0;
    const aligned = new RegExp('^(?:' + pattern + ')[ \\t]*(?:\\n|$)', 'gm');
    body = body.replace(aligned, (match, offset: number) => {
      while (literals[literal]?.end <= offset) literal++;
      return literals[literal]?.start < offset + match.length ? match : '';
    });
    // Preserve any whitespace belonging to a final unfinished code block.
    if (!literals.length || literal === literals.length) body = body.trimEnd();
  }
  return { body, signature };
}

/** Lark text has no code regions. Break only the remaining literal code tags
 * at the transport boundary, preserving their on-screen spelling. */
export function inertPersonalText(text: string): string {
  return text.replace(/<(?=\/?at\b)/gi, '<\u200b');
}

export function signedPersonalText(parts: OwnerSendSignatureParts): string {
  return inertPersonalText([parts.body, parts.signature].filter(Boolean).join('\n\n'));
}
