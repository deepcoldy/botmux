import { containsGfmTable } from './gfm-table.js';

export const ADAPTIVE_REPLIES_ENV = 'BOTMUX_ADAPTIVE_REPLIES';

/** The model controls presentation only. Never interpret its body as card JSON
 * or let it supply recipients. The caller owns routing and all card actions. */
export function adaptiveRepliesEnabled(cfg: {
  adaptiveReplies?: boolean; replyCardMode?: string; apiOnly?: boolean;
}): boolean {
  return cfg.adaptiveReplies === true && !cfg.apiOnly && (!cfg.replyCardMode || cfg.replyCardMode === 'legacy');
}

export function adaptiveBubble(text: string, format?: string, recipients: string[] = []) {
  // Use the existing renderer for native card features and oversized bodies.
  if (format === 'card' || text.length > 24_000 || !text.trim()) return;
  if (containsGfmTable(text) || /<at\b|!\[[^\n\[\]]*\]\(|^```(?:mermaid|chart)/im.test(text)
    || recipients.some(id => !/^ou_[a-zA-Z0-9_-]+$/.test(id))) return;
  // Transcript-only models express their choice with Markdown, with no
  // control tokens in stored history or in a late reply after a config change.
  const rich = format === 'post' || (!format && /^(?:#{1,6} |[-*+] |\d+\. |```)|\*\*[^\n]+?\*\*|\[[^\n\[\]]+\]\(https?:/m.test(text));
  const ids = [...new Set(recipients)];
  if (rich) {
    const mentions = ids.map(user_id => ({ tag: 'at', user_id }));
    const content = JSON.stringify({ zh_cn: { content: [...(mentions.length ? [mentions] : []), [{ tag: 'md', text }]] } });
    if (Buffer.byteLength(content) <= 24_000) return { msgType: 'post', content };
  } else {
    const content = ids.map(id => `<at user_id="${id}"></at> `).join('') + text;
    if (Buffer.byteLength(JSON.stringify({ text: content })) <= 24_000) return { msgType: 'text', content };
  }
}
