import MarkdownIt from 'markdown-it';
import { repairCardStrongPunctuation } from '../im/lark/card-strong-punctuation.js';
import { markdownLiteralRanges } from '../services/markdown-literal-ranges.js';
import type { OwnerSendSignatureParts } from './owner-send-signature.js';
import { personalFlatMarkdown } from './personal-flat-markdown.js';

export type OwnerPostStyle = 'bold' | 'italic' | 'underline' | 'lineThrough';
/** One Feishu post content node. `at` nodes carry an id resolved by the caller. */
export type OwnerPostNode =
  | { tag: 'text'; text: string; style?: OwnerPostStyle[]; un_escape?: boolean }
  | { tag: 'at'; user_id: string }
  | { tag: 'a'; text: string; href: string }
  | { tag: 'md'; text: string };

export interface OwnerSignedPayload {
  msg_type: 'text' | 'post';
  content: string;
}

export interface OwnerMarkdownMention {
  id: string;
}

export interface OwnerMarkdownInlineMention extends OwnerMarkdownMention {
  start: number;
  end: number;
  name?: string;
}

/** A configured signature is a separate Markdown quote, including every line. */
export function ownerSignatureQuoteText(signature: string): string {
  return signature.split('\n').map(line => `> ${line}`).join('\n');
}

export function ownerSignatureQuoteNode(signature: string): OwnerPostNode {
  return { tag: 'md', text: ownerSignatureQuoteText(signature) };
}

/** Serialize the `zh_cn` post envelope shared by owner send transports. */
export function stringifyOwnerPostContent(rows: readonly (readonly OwnerPostNode[])[]): string {
  return JSON.stringify({ zh_cn: { content: rows } });
}

/**
 * Keep authored at-looking text inert. Only mentions already resolved by the
 * transport may become structured `at` nodes; everything else remains visible
 * text rather than an identity chosen by model output or an external document.
 */
export function neutralizeOwnerPostAtTags(text: string): string {
  return text
    .replace(/<\/?at\b[^>]*>/gi, tag => `&lt;${tag.slice(1, -1)}&gt;`)
    .replace(/<(?=\/?at\b)/gi, '&lt;');
}

const inlineMarkdown = new MarkdownIt({ html: false, linkify: false }).disable('image');

function safeHttpHref(value: string | null): string | undefined {
  if (!value || /[\u0000-\u0020\u007f]/.test(value) || !/^https?:\/\//i.test(value)) return undefined;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname ? value : undefined;
  } catch {
    return undefined;
  }
}

function sameStyles(left: readonly OwnerPostStyle[] | undefined, right: readonly OwnerPostStyle[] | undefined): boolean {
  const a = left ?? [];
  const b = right ?? [];
  return a.length === b.length && a.every((style, index) => style === b[index]);
}

function pushText(
  nodes: OwnerPostNode[],
  text: string,
  styles: readonly OwnerPostStyle[],
  href?: string,
): void {
  if (!text) return;
  const safeText = neutralizeOwnerPostAtTags(text);
  if (href) {
    nodes.push({ tag: 'a', text: safeText, href });
    return;
  }
  const style = styles.length ? [...styles] : undefined;
  const previous = nodes.at(-1);
  if (previous?.tag === 'text' && sameStyles(previous.style, style)) previous.text += safeText;
  else nodes.push({ tag: 'text', text: safeText, ...(style ? { style } : {}), un_escape: true });
}

interface MentionMarker {
  marker: string;
  id: string;
  display: string;
}

function mentionMarkerSource(line: string, mentions: readonly OwnerMarkdownInlineMention[]): {
  text: string;
  markers: MentionMarker[];
} {
  if (!mentions.length) return { text: neutralizeOwnerPostAtTags(line), markers: [] };
  let open = '\uE000';
  let close = '\uE001';
  while (line.includes(open) || line.includes(close)) {
    open += '\uE000';
    close += '\uE001';
  }
  let text = '';
  let cursor = 0;
  const markers: MentionMarker[] = [];
  for (const [index, mention] of mentions.entries()) {
    text += neutralizeOwnerPostAtTags(line.slice(cursor, mention.start));
    const marker = `${open}${index}${close}`;
    const raw = line.slice(mention.start, mention.end);
    const label = /<at\b[^>]*>([\s\S]*)<\/at\s*>/i.exec(raw)?.[1] ?? '';
    markers.push({ marker, id: mention.id, display: `@${mention.name || label || mention.id}` });
    text += marker;
    cursor = mention.end;
  }
  text += neutralizeOwnerPostAtTags(line.slice(cursor));
  return { text, markers };
}

interface MarkdownReferenceEnv {
  references?: Record<string, { href: string; title: string }>;
}

function structuredPreparedLine(
  source: string,
  markers: readonly MentionMarker[],
  env: MarkdownReferenceEnv,
  emittedMarkers: Set<string> = new Set(),
): OwnerPostNode[] {
  const markerByText = new Map(markers.map(item => [item.marker, item] as const));
  const markerPattern = markers.length
    ? new RegExp([...markerByText.keys()].map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g')
    : undefined;
  const nodes: OwnerPostNode[] = [];
  const styles = new Set<OwnerPostStyle>();
  let href: string | undefined;

  const content = (value: string): void => {
    if (!markerPattern) {
      pushText(nodes, value, [...styles], href);
      return;
    }
    let cursor = 0;
    for (const match of value.matchAll(markerPattern)) {
      pushText(nodes, value.slice(cursor, match.index), [...styles], href);
      const marker = markerByText.get(match[0])!;
      if (!emittedMarkers.has(marker.marker)) {
        nodes.push({ tag: 'at', user_id: marker.id });
        emittedMarkers.add(marker.marker);
      } else {
        // A table header is repeated for every mobile row. Only the original
        // occurrence may emit an executable mention; copies remain visible text.
        pushText(nodes, marker.display, [...styles], href);
      }
      cursor = match.index + match[0].length;
    }
    pushText(nodes, value.slice(cursor), [...styles], href);
  };

  for (const token of inlineMarkdown.parseInline(source, env)[0]?.children ?? []) {
    switch (token.type) {
      case 'strong_open': styles.add('bold'); break;
      case 'strong_close': styles.delete('bold'); break;
      case 'em_open': styles.add('italic'); break;
      case 'em_close': styles.delete('italic'); break;
      case 's_open': styles.add('lineThrough'); break;
      case 's_close': styles.delete('lineThrough'); break;
      case 'link_open': href = safeHttpHref(token.attrGet('href')); break;
      case 'link_close': href = undefined; break;
      case 'code_inline':
        // Structured text nodes have no code-span tag. Retain the delimiters so
        // inline code remains visibly distinct and its Markdown is never parsed.
        content(`${token.markup}${token.content}${token.markup}`);
        break;
      case 'softbreak':
      case 'hardbreak': pushText(nodes, '\n', [...styles], href); break;
      default: content(token.content); break;
    }
  }
  return nodes;
}

function structuredLine(
  line: string,
  mentions: readonly OwnerMarkdownInlineMention[],
  env: MarkdownReferenceEnv = {},
): OwnerPostNode[] {
  const prepared = mentionMarkerSource(line, mentions);
  const source = personalFlatMarkdown(repairCardStrongPunctuation(prepared.text), 'post');
  return structuredPreparedLine(source, prepared.markers, env);
}

/**
 * Project Markdown prose to the text/link/style nodes exposed by Lark's
 * compatibility post view. Literal code ranges stay verbatim; this is also the
 * echo-fingerprint counterpart of the structured-line encoder above.
 */
export function ownerMarkdownTextPostNodes(text: string): OwnerPostNode[] {
  if (!text) return [];
  const env: MarkdownReferenceEnv = {};
  const tokens = inlineMarkdown.parse(text, env);
  let source = text;
  if (Object.keys(env.references ?? {}).length) {
    // Reference definitions are not visible content. Use the full parser's line
    // maps to omit them (including multiline titles), then resolve remaining
    // reference links against that same full-document environment.
    const covered = tokens.filter(token => token.map).map(token => token.map!);
    source = text.split('\n').filter((line, index) => !line.trim()
      || covered.some(([start, end]) => index >= start && index < end)).join('\n')
      .replace(/^\n+|\n+$/g, '');
  }
  if (!source) return [];
  const nodes: OwnerPostNode[] = [];
  const literals = markdownLiteralRanges(source, { includeOpenFences: true, multiline: true });
  let cursor = 0;
  const prose = (chunk: string): void => {
    const lines = chunk.split('\n');
    for (const [index, line] of lines.entries()) {
      if (index) pushText(nodes, '\n', []);
      for (const node of structuredLine(line, [], env)) {
        if (node.tag === 'text') pushText(nodes, node.text, node.style ?? []);
        else nodes.push(node);
      }
    }
  };
  for (const range of literals) {
    prose(source.slice(cursor, range.start));
    pushText(nodes, source.slice(range.start, range.end), []);
    cursor = range.end;
  }
  prose(source.slice(cursor));
  return nodes;
}

function markdownRow(source: string): OwnerPostNode[] | undefined {
  const text = personalFlatMarkdown(
    repairCardStrongPunctuation(neutralizeOwnerPostAtTags(source)),
    'post',
  );
  return text.trim() ? [{ tag: 'md', text: neutralizeOwnerPostAtTags(text) }] : undefined;
}

function referencePrelude(env: MarkdownReferenceEnv): string {
  return Object.entries(env.references ?? {}).map(([label, reference]) => {
    const href = reference.href.replace(/>/g, '%3E');
    const title = reference.title ? ` "${reference.title.replace(/"/g, '\\"')}"` : '';
    return `[${label}]: <${href}>${title}`;
  }).join('\n');
}

/** Split only after the complete Markdown document has been normalized. Shared
 * reference definitions are re-attached to any later md row that needs them. */
function normalizedMarkdownRow(source: string, references: string): OwnerPostNode[] | undefined {
  let text = neutralizeOwnerPostAtTags(source).replace(/^\n+|\n+$/g, '');
  if (!text.trim()) return undefined;
  const localEnv: MarkdownReferenceEnv = {};
  const tokens = inlineMarkdown.parse(text, localEnv);
  // Reference definitions are parseable but intentionally have no visible row.
  if (!tokens.length && Object.keys(localEnv.references ?? {}).length) return undefined;
  if (references && text.includes('[')) {
    // Always put the full document's effective definitions first. A later local
    // duplicate must not override the original first-definition-wins meaning.
    text = `${references}\n${text}`;
  }
  return [{ tag: 'md', text }];
}

function usableInlineMentions(
  body: string,
  mentions: readonly OwnerMarkdownInlineMention[],
): OwnerMarkdownInlineMention[] {
  const literals = markdownLiteralRanges(body, { includeOpenFences: true, multiline: true });
  const sorted = mentions
    .filter(mention => Number.isSafeInteger(mention.start) && Number.isSafeInteger(mention.end)
      && mention.start >= 0 && mention.end > mention.start && mention.end <= body.length
      && !body.slice(mention.start, mention.end).includes('\n')
      && !literals.some(range => mention.start < range.end && mention.end > range.start))
    .sort((left, right) => left.start - right.start || left.end - right.end);
  return sorted.filter((mention, index) => index === 0 || mention.start >= sorted[index - 1]!.end);
}

function explicitMentionNodes(mentions: readonly OwnerMarkdownMention[]): OwnerPostNode[] {
  return mentions.flatMap((mention, index): OwnerPostNode[] => [
    ...(index ? [{ tag: 'text', text: ' ', un_escape: true } as const] : []),
    { tag: 'at', user_id: mention.id },
  ]);
}

function bodyRows(
  body: string,
  mentions: readonly OwnerMarkdownMention[],
  inlineMentions: readonly OwnerMarkdownInlineMention[],
): OwnerPostNode[][] {
  const inline = usableInlineMentions(body, inlineMentions);
  if (!mentions.length && !inline.length) {
    const row = markdownRow(body);
    return row ? [row] : [];
  }

  // Replace authorized inline mentions before block normalization so their
  // markers survive tables, headings and nested structures. Reference parsing
  // also runs before splitting, preserving the original document context.
  const prepared = mentionMarkerSource(body, inline);
  const env: MarkdownReferenceEnv = {};
  inlineMarkdown.parse(prepared.text, env);
  const references = referencePrelude(env);
  const normalized = personalFlatMarkdown(repairCardStrongPunctuation(prepared.text), 'post');
  const lines = normalized.split('\n');
  const structured = new Set<number>();
  for (const [index, line] of lines.entries()) {
    if (prepared.markers.some(item => line.includes(item.marker))) structured.add(index);
  }

  const firstContent = lines.findIndex(line => line.trim().length > 0);
  // A fence, indented block or reference definition owns its block context.
  // Keep an explicit prefix beside (rather than inside) that complete block.
  const separatePrefix = firstContent >= 0 && (
    /^(?:\s{0,3}(?:`{3,}|~{3,})|(?: {4}|\t)|\s{0,3}\[[^\]]+\]:)/.test(lines[firstContent]!)
    || (!!references && mentions.length > 0)
  );
  const prefixRow = explicitMentionNodes(mentions);
  if (mentions.length && firstContent >= 0 && !separatePrefix) structured.add(firstContent);

  const rows: OwnerPostNode[][] = [];
  const emittedMarkers = new Set<string>();
  let plainLines: string[] = [];
  const flush = (): void => {
    const row = normalizedMarkdownRow(plainLines.join('\n'), references);
    if (row) rows.push(row);
    plainLines = [];
  };
  for (const [index, line] of lines.entries()) {
    if (!structured.has(index)) {
      plainLines.push(line);
      continue;
    }
    flush();
    const nodes = structuredPreparedLine(line, prepared.markers, env, emittedMarkers);
    const withPrefix = mentions.length && index === firstContent && !separatePrefix;
    const first = nodes[0];
    const mergePrefixSpace = withPrefix && first?.tag === 'text' && !first.style;
    const bodyNodes = mergePrefixSpace
      ? [{ ...first!, text: ` ${first!.text}` }, ...nodes.slice(1)]
      : nodes;
    const row = withPrefix
      ? [...prefixRow, ...(!mergePrefixSpace && nodes.length ? [{ tag: 'text', text: ' ', un_escape: true } as const] : []), ...bodyNodes]
      : nodes;
    if (row.length) rows.push(row);
  }
  flush();
  if (mentions.length && (separatePrefix || firstContent < 0)) rows.unshift(prefixRow);
  return rows;
}

/**
 * Encode an owner body as Feishu rich text. Mention-free Markdown remains one
 * `md` row. Lines with resolved mentions use only `at`/`text`/`a` nodes, while
 * adjacent mention-free blocks stay independent `md` rows. A signature is
 * always a final standalone quote row.
 */
export function buildOwnerMarkdownPostPayload(
  parts: OwnerSendSignatureParts,
  mentions: readonly OwnerMarkdownMention[] = [],
  inlineMentions: readonly OwnerMarkdownInlineMention[] = [],
): OwnerSignedPayload {
  const rows = bodyRows(parts.body, mentions, inlineMentions);
  if (parts.signature) rows.push([ownerSignatureQuoteNode(parts.signature)]);
  if (!rows.length) {
    return { msg_type: 'text', content: JSON.stringify({ text: neutralizeOwnerPostAtTags(parts.body) }) };
  }
  return { msg_type: 'post', content: stringifyOwnerPostContent(rows) };
}
