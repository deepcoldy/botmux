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

// Legacy card controls carry their callback payload in a top-level `value`.
// The exemption stays tag-scoped: tag-less table rows also use a `value` key
// for visible lark_md cells and must keep being cleaned.
const LEGACY_CALLBACK_CONTROL_TAGS = ['button', 'overflow', 'select_static', 'multi_select_static'] as const;

// VChart `chart_spec` field bindings: these string values name keys in
// `chart_spec.data.values` rows (the walk transforms values, never object
// keys), so they are machine references. Rewriting them while row keys stay
// intact breaks the chart's data binding (Object.hasOwn(row, xField) false).
// Chart/axis/legend titles live under `title.text` and are still cleaned.
const CHART_FIELD_REFERENCE_KEYS = new Set(['xField', 'yField', 'seriesField', 'valueField', 'categoryField']);

function isCallbackBehavior(node: unknown): node is Record<string, unknown> {
  return Boolean(node && typeof node === 'object' && !Array.isArray(node)
    && (node as Record<string, unknown>).type === 'callback');
}

/** A select/overflow option: its `value` is the machine identity returned as
 * `action.option` and matched exactly by card handlers, so it stays verbatim;
 * only the rendered `text` subtree is mention-cleaned. */
function mentionlessOption<T>(option: T): T {
  if (!option || typeof option !== 'object' || Array.isArray(option)) return mentionlessNode(option);
  const opt = option as Record<string, unknown>;
  return Object.fromEntries(Object.entries(opt).map(([key, child]) =>
    [key, key === 'value' ? child : mentionlessNode(child)])) as T;
}

function mentionlessNode<T>(node: T): T {
  if (typeof node === 'string') return mentionlessText(node) as T;
  if (Array.isArray(node)) return node.map(child => mentionlessNode(child)) as T;
  if (!node || typeof node !== 'object') return node;
  const value = node as Record<string, unknown>;
  // Rich-post mentions are structured elements, rather than markdown tags.
  if (value.tag === 'at' || value.tag === 'at_all') {
    return { tag: 'text', text: mentionlessText(typeof value.user_name === 'string'
      ? value.user_name : typeof value.text === 'string' ? value.text : '用户') } as T;
  }
  const legacyCallbackControl = (LEGACY_CALLBACK_CONTROL_TAGS as readonly string[]).includes(String(value.tag));
  return Object.fromEntries(Object.entries(value).map(([key, child]) => {
    // Chart field references bind to data row keys: keep verbatim.
    if (CHART_FIELD_REFERENCE_KEYS.has(key)) return [key, child];
    // Legacy controls: `value` is the callback payload — an object, array, or
    // JSON-encoded string (card-action-data normalizes all three). It is machine
    // data, not rendered text, so keep the whole subtree verbatim.
    if (key === 'value' && legacyCallbackControl) return [key, child];
    // Card 2.0 interactive components (input, select_person, picker, ...) attach
    // callbacks via `behaviors`. A callback behavior's `value` is opaque state
    // for every parent tag and every value type; other behavior kinds
    // (open_url, ...) are ordinary configuration and still get cleaned.
    if (key === 'behaviors' && Array.isArray(child)) {
      return [key, child.map(behavior => (isCallbackBehavior(behavior) ? behavior : mentionlessNode(behavior)))];
    }
    // Selection controls (select_static / multi_select_static / overflow):
    // `options[].value` is the option identity and `initial_option` /
    // `selected_values` point at those identities. Rewriting them makes a
    // legitimate at-shaped identity fail the handler's exact match ("option
    // expired"); only the option's visible `text` should be cleaned.
    if (key === 'options' && Array.isArray(child)) {
      return [key, child.map(option => mentionlessOption(option))];
    }
    if (key === 'initial_option' || key === 'selected_values') return [key, child];
    return [key, mentionlessNode(child)];
  })) as T;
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
