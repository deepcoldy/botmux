import MarkdownIt from 'markdown-it';

type Node = { tag: 'text'; text: string; style?: string[] } | { tag: 'a'; text: string; href: string };

// Never pass model-generated Markdown to Lark verbatim. Only text and web
// links are emitted, so raw mentions, images and HTML cannot become actions.
const markdown = new MarkdownIt({ html: false, linkify: true }).disable('image');
markdown.linkify.set({ fuzzyLink: false, fuzzyEmail: false });

function inline(line: string): Node[] {
  const nodes: Node[] = [];
  const styles = new Set<string>();
  let href: string | undefined;
  for (const token of markdown.parseInline(line, {})[0]?.children ?? []) {
    switch (token.type) {
      case 'strong_open': styles.add('bold'); break;
      case 'strong_close': styles.delete('bold'); break;
      case 'em_open': styles.add('italic'); break;
      case 'em_close': styles.delete('italic'); break;
      case 'link_open': {
        const url = token.attrGet('href');
        if (url && /^https?:\/\//i.test(url)) href = url;
        break;
      }
      case 'link_close': href = undefined; break;
      default:
        if (!token.content) break;
        nodes.push(href ? { tag: 'a', href, text: token.content }
          : { tag: 'text', text: token.content, ...(styles.size ? { style: [...styles] } : {}) });
    }
  }
  return nodes;
}

function paragraphs(text: string): Node[][] {
  const rows: Node[][] = [];
  let fence = '';
  for (const line of text.split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && !fence) { fence = marker; continue; }
    if (fence && line.trim().startsWith(fence) && line.trim() === marker) { fence = ''; continue; }
    const row: Node[] = fence ? [{ tag: 'text', text: line }] : inline(line.replace(/^(\s*)[-*+]\s+/, '$1• '));
    rows.push(row.length ? row : [{ tag: 'text', text: ' ' }]);
  }
  return rows;
}

// Mirror the link projections in the two Lark inbound parsers. Formatting
// markers such as bold are removed by the same parser used for sending.
export function signaturePostForms(template: string): Set<string> {
  const rows = paragraphs(template);
  const forms = new Set([template]);
  for (const gap of ['', ' ']) {
    forms.add(rows.map(row => row.map(node => node.tag === 'a' && node.text !== node.href
      ? node.text + gap + '(' + node.href + ')' : node.text).join('')).join('\n'));
  }
  return forms;
}

// Only the owner's configured signature can mention the sending app. Never
// interpret model content, arbitrary IDs or the all-members target as mentions.
function signatureRows(signature: string, bot?: { openId?: string; name?: string }) {
  const botOpenId = bot?.openId;
  type Part = Node | { tag: 'at'; user_id: string };
  return paragraphs(signature).map(row => row.flatMap((node): Part[] => {
    if (node.tag !== 'text' || !node.text.includes('@{{bot}}')) return [node];
    const parts: Part[] = [];
    for (const [i, text] of node.text.split('@{{bot}}').entries()) {
      if (i) parts.push(botOpenId && /^ou_[a-zA-Z0-9_]+$/.test(botOpenId)
        ? { tag: 'at', user_id: botOpenId } : { tag: 'text', text: '@' + (bot?.name || 'bot') });
      if (text) parts.push({ ...node, text });
    }
    return parts;
  }));
}

export function substituteOwnerMessage(text: string, signature?: string, bot?: { openId?: string; name?: string }) {
  // Lark interprets at tags even in plain text. Break the tag invisibly,
  // leaving comparisons, code and the normal rich post untouched.
  const fallback = () => ({
    msg_type: 'text',
    content: JSON.stringify({ text: text.replace(/<(?=\/?at\b)/gi, '<\u200b') }),
  });
  // Bound formatting overhead before the provider request. Never replay a
  // failed post as text: an ambiguous response may already have delivered it.
  if (Buffer.byteLength(text) > 100_000) return fallback();
  const suffix = signature?.trim();
  const body = text.trimEnd();
  // Parse the frozen signature separately, even after an unclosed code fence.
  const rows = suffix && body.endsWith(`\n${suffix}`)
    ? [...paragraphs(body.slice(0, -suffix.length - 1)), ...signatureRows(suffix, bot)]
    : paragraphs(body);
  const content = JSON.stringify({ zh_cn: { content: rows } });
  return rows.length && Buffer.byteLength(content) <= 120_000 ? { msg_type: 'post', content } : fallback();
}
