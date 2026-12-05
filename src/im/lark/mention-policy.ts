import { neutralizeLarkAtTags } from '../../services/send-policy.js';

/** Process-local opt-in for an isolated automation instance. Both values are
 * required so calls made with a different application's client stay untouched. */
export function larkMentionsDisabled(larkAppId: string): boolean {
  return process.env.BOTMUX_LARK_MENTION_POLICY === 'none'
    && process.env.BOTMUX_LARK_MENTION_APP_ID === larkAppId;
}

function mentionlessText(text: string): string {
  // Keep a tag's visible label when present; an empty footer tag has no useful
  // text. Neutralize incomplete tags too, including intermediate stream frames.
  return neutralizeLarkAtTags(text.replace(/<at(?:\s[^>]*)?>\s*([\s\S]*?)<\/at\s*>/giu,
    (_tag, label: string) => label));
}

function mentionlessNode<T>(node: T, callbackBehavior = false): T {
  if (typeof node === 'string') return mentionlessText(node) as T;
  if (Array.isArray(node)) return node.map(child => mentionlessNode(child)) as T;
  if (!node || typeof node !== 'object') return node;
  const value = node as Record<string, unknown>;
  // Rich-post mentions are structured elements, rather than markdown tags.
  if (value.tag === 'at' || value.tag === 'at_all') {
    return { tag: 'text', text: mentionlessText(typeof value.user_name === 'string'
      ? value.user_name : typeof value.text === 'string' ? value.text : '用户') } as T;
  }
  const callbackControl = ['button', 'overflow', 'select_static', 'multi_select_static'].includes(String(value.tag));
  return Object.fromEntries(Object.entries(value).map(([key, child]) =>
    // Callback payload is machine data, not rendered text. Keep owner and
    // retry identities intact while removing mentions from the visible card.
    [key, key === 'value' && (callbackControl || callbackBehavior)
      && child && typeof child === 'object' && !Array.isArray(child) ? child
      : key === 'behaviors' && callbackControl && Array.isArray(child)
        ? child.map(behavior => mentionlessNode(behavior, behavior?.type === 'callback'))
        : mentionlessNode(child)])) as T;
}

export function prepareLarkMentionNode<T>(larkAppId: string, node: T): T {
  return larkMentionsDisabled(larkAppId) ? mentionlessNode(node) : node;
}

export function prepareLarkMentionContent(larkAppId: string, content: string, msgType: string): string {
  if (!larkMentionsDisabled(larkAppId)) return content;
  if (msgType === 'text') return mentionlessText(content);
  if (msgType !== 'interactive' && msgType !== 'post') return content;
  // Parse before transforming: escaped JSON strings can also contain native
  // tags, and rich-post at elements need to become ordinary text nodes.
  try { return JSON.stringify(mentionlessNode(JSON.parse(content))); }
  catch { return mentionlessText(content); }
}
