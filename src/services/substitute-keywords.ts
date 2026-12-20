import { resolvePostBody } from '../im/lark/message-parser.js';

/** Canonical text projection used by both initial and deferred substitute gates.
 * Includes post titles and link text, never mention labels or quoted/history data. */
export function substituteKeywordText(message: { content?: string; mentions?: Array<{ key?: string }> }): string {
  try {
    const content = JSON.parse(message.content ?? '{}');
    if (typeof content?.text === 'string') {
      let text = content.text as string;
      for (const mention of message.mentions ?? []) {
        if (mention.key) text = text.split(mention.key).join(' ');
      }
      return text.replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi, ' ');
    }
    // Reuse the locale-agnostic post projection so ja_jp/de_de/… rich-text
    // bodies match the same as zh_cn/en_us instead of being silently dropped.
    const post = resolvePostBody(content);
    const paragraphs = post.content.map((paragraph: unknown) => {
      if (!Array.isArray(paragraph)) return '';
      return paragraph.map(node =>
        (node?.tag === 'text' || node?.tag === 'a') && typeof node.text === 'string'
          ? node.text : ' ',
      ).join('');
    });
    return [post.title, ...paragraphs].join('\n');
  } catch {
    return '';
  }
}

/** Match only text authored in this message, never mention labels or quoted/history data. */
export function matchesSubstituteKeywords(
  keywords: string[] | undefined,
  message: { content?: string; mentions?: Array<{ key?: string }> },
): boolean {
  if (!keywords?.length) return true;
  const lower = substituteKeywordText(message).toLowerCase();
  return keywords.some(keyword => lower.includes(keyword.toLowerCase()));
}
