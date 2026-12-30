import { createHash } from 'node:crypto';
import { extractCardContent, hasResolvedCardText, unwrapUserDslContent } from '../im/lark/message-parser.js';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const visible = (text: string) => text.replace(/<\/?font\b[^<>]*>/gi, '').replace(/\r\n?/g, '\n').trim();

type CardFingerprint = { layout?: string; texts: string[] };
const sha256 = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export function storedCardFingerprint(value: unknown): value is Required<CardFingerprint> {
  const fingerprint = value as CardFingerprint | null;
  return !!fingerprint && sha256(fingerprint.layout) && Array.isArray(fingerprint.texts)
    && fingerprint.texts.length > 0 && fingerprint.texts.length <= 4 && fingerprint.texts.every(sha256);
}

function staticTable(node: Record<string, any>) {
  const { columns, rows } = node;
  if (!Array.isArray(columns) || !columns.length || columns.length > 4
      || !Array.isArray(rows) || !rows.length || rows.length > 10) return;
  if (!columns.every((column, i) => column?.name === 'c' + i && typeof column.display_name === 'string'
      && column.data_type === 'lark_md' && !column.actions && !column.behaviors)) return;
  if (!rows.every(row => row && typeof row === 'object' && !Array.isArray(row)
      && Object.keys(row).length === columns.length && columns.every(column => typeof row[column.name] === 'string'))) return;
  return [columns.map(c => c.display_name), ...rows.map(row => columns.map(c => row[c.name]))];
}

/** Lark may deliver the original DSL, its user_dsl wrapper, a simplified
 * paragraph array, or the merged text produced by the history resolver.
 * Store digests only. When structure survives, require the exact layout;
 * for a text projection require the entire answer including the footer. */
export function personalCardFingerprint(content: unknown): CardFingerprint | undefined {
  if (!content || (typeof content !== 'object' && typeof content !== 'string')) return;
  const source = typeof content === 'string' ? content : JSON.stringify(content);
  const decoded = JSON.parse(unwrapUserDslContent(source) ?? source);
  const card = decoded?.user_dsl && typeof decoded.user_dsl === 'object' ? decoded.user_dsl : decoded;
  if (!card || card.header || card.title || card.card_link || card.actions || card.behaviors) return;
  const rows = card.body?.elements ?? card.elements;
  if (!Array.isArray(rows) || Array.isArray(rows[0])) {
    const raw = JSON.stringify(card);
    if (Array.isArray(rows)) {
      if (!rows.length || !rows.every(row => Array.isArray(row)
        && row.every(node => node?.tag === 'text' || node?.tag === 'a'))) return;
    } else if (!hasResolvedCardText(raw)) return;
    const text = visible(extractCardContent(raw));
    return text && text !== '[卡片]' ? { texts: [digest(text)] } : undefined;
  }
  const parts: string[] = [];
  const withoutPanelTitles: string[] = [];
  const shape: string[] = [];
  let tables = 0;
  const add = (tag: string, value: unknown) => {
    const text = typeof value === 'string' && visible(value);
    if (!text) return false;
    shape.push(tag);
    parts.push(text);
    if (tag !== 'panel') withoutPanelTitles.push(text);
    return true;
  };
  for (const node of rows) {
    if (!node || node.behaviors || node.actions) return;
    if (node.tag === 'hr') shape.push('hr');
    else if (node.tag === 'table') {
      const cells = staticTable(node);
      if (!cells || ++tables > 4 || !add('table', cells.flat().join('\n'))) return;
      shape.push(digest(cells));
    } else if (node.tag === 'markdown') {
      if (node.text_size && !['heading-2', 'notation', 'normal'].includes(node.text_size)) return;
      // Lark reads can omit text_size. The title still occupies its own row.
      if (!add('markdown', node.content)) return;
    } else if (node.tag === 'collapsible_panel') {
      const nested = node.elements;
      if (node.expanded === true || !Array.isArray(nested) || nested.length !== 1 || nested[0]?.tag !== 'markdown'
        || nested[0].actions || nested[0].behaviors
        || !add('panel', node.header?.title?.content) || !add('markdown', nested[0].content)) return;
    } else return;
  }
  if (!parts.length || (shape[0] !== 'markdown' && shape[0] !== 'table')) return;
  // The existing history parser may omit collapsible headers. Never accept
  // an isolated title, an upgrade notice or the signature as an alternate key.
  const texts = new Set([digest(parts.join('\n')), digest(withoutPanelTitles.join('\n'))]);
  if (tables) {
    // The history resolver reconstructs a complete pipe table. Never accept
    // a projection that silently lost the cells.
    const projection = visible(extractCardContent(JSON.stringify(card)));
    if (projection.includes('| ---')) texts.add(digest(projection));
  }
  return { layout: digest([shape, parts]), texts: [...texts] };
}
