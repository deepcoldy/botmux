import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';

const kinds = ['preview_rerun', 'preview_keep_lease', 'preview_release', 'preview_toggle_mock'] as const;
export interface PreviewAction {
  id: string;
  label: string;
  action: typeof kinds[number];
  target?: string;
}

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/u;

/**
 * Feishu IM uuid for a preview-card POST (32 hex chars, inside the
 * `[A-Za-z0-9_-]{1,50}` wire pattern).
 *
 * First post: derived only from the on-disk card path identity, so retries of
 * the same `--key` stay idempotent. A re-creation after a terminal PATCH
 * failure mixes in the dead message id. It MUST differ from the first post's
 * uuid or Feishu's 1-hour server-side uuid dedupe returns the withdrawn
 * message id instead of opening a new card (see the sendMessage uuid
 * contract), yet it stays stable across retries of that same replacement so a
 * re-post can never duplicate.
 */
export function derivePreviewCardPostUuid(cardPath: string, replacedMessageId?: string): string {
  const cardIdentity = basename(cardPath).slice(0, 32);
  if (!replacedMessageId) return cardIdentity;
  return createHash('sha256')
    .update(JSON.stringify(['botmux.preview-card.replace.v1', cardIdentity, replacedMessageId]))
    .digest('hex')
    .slice(0, 32);
}

export function parsePreviewActions(value: unknown): PreviewAction[] {
  if (!Array.isArray(value) || value.length > 20) throw new Error('Expected up to 20 preview actions');
  const ids = new Set<string>();
  return value.map(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)
      || Object.keys(raw).some(k => !['id', 'label', 'action', 'target'].includes(k))
      || typeof raw.id !== 'string' || !identifier.test(raw.id) || ids.has(raw.id)
      || !kinds.includes(raw.action)
      || typeof raw.label !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(raw.label)
      || (raw.target !== undefined && (typeof raw.target !== 'string' || !identifier.test(raw.target)))) {
      throw new Error('Invalid preview action');
    }
    ids.add(raw.id);
    return { id: raw.id, label: raw.label, action: raw.action, ...(raw.target !== undefined ? { target: raw.target } : {}) };
  });
}

export const previewCardUsage = 'card upsert --key <cardKey> [--title <title>] [--body <Markdown> | stdin] [--images <csv>] [--actions <JSON>] [--session-id <id>] [--no-mention] (card actions)';

export const previewCardHelp = [
  'botmux ' + previewCardUsage,
  '--actions: [{ "id": "rerun", "label": "重试", "action": "preview_rerun", "target": "android" }]',
  '动作类型：' + kinds.join(' / '),
  'BOTMUX_PREVIEW_ACTION_HOOK：绝对可执行路径，参数依次为 sessionId、action、id、可选 target。',
  'BOTMUX_ON_SESSION_CLOSE_HOOK：绝对可执行路径，参数为 sessionId 和 closed 或 suspended。',
].join('\n');

export type PreviewCardOptions = ReturnType<typeof parsePreviewCardArgs>;

export function parsePreviewCardArgs(args: string[]) {
  const { values } = parseArgs({ args, options: {
    key: { type: 'string' }, title: { type: 'string', default: '预览' }, body: { type: 'string' },
    images: { type: 'string', multiple: true }, actions: { type: 'string' },
    'session-id': { type: 'string' }, 'no-mention': { type: 'boolean' },
  } });
  if (!values.key?.trim() || values.key.length > 512) throw new Error('Expected --key (1 to 512 characters)');
  return { key: values.key, title: values.title, body: values.body, sessionId: values['session-id'],
    images: (values.images ?? []).flatMap(item => item.split(',')), actions: parsePreviewActions(JSON.parse(values.actions ?? '[]')) };
}

export function isPreviewImageKey(value: string): boolean {
  return /^img_[A-Za-z0-9_-]+$/.test(value);
}

export function addPreviewImages(card: Record<string, unknown>, images: string[]): void {
  if (!images.length) return;
  const { elements } = card.body as { elements: Array<{ tag: string }> };
  const panel = {
    tag: 'collapsible_panel', expanded: true,
    header: { title: { tag: 'plain_text', content: `截图（${images.length}）` } },
    elements: images.map((img_key, i) => ({ tag: 'img', img_key, alt: { tag: 'plain_text', content: `图 ${i + 1}` } })),
  };
  elements.splice(elements[0]?.tag === 'markdown' ? 1 : 0, 0, panel);
}

export function buildPreviewCard(input: { title: string; body: string; actions: PreviewAction[] },
  sessionId: string, key: string) {
  return { schema: '2.0', config: { update_multi: true },
    header: { title: { tag: 'plain_text', content: input.title }, template: 'blue' },
    body: { elements: [
      ...(input.body ? [{ tag: 'markdown', content: input.body }] : []),
      ...input.actions.map(a => ({ tag: 'button', text: { tag: 'plain_text', content: a.label },
        behaviors: [{ type: 'callback', value: { action: 'preview_card_action', session_id: sessionId, card_key: key,
          key: a.id, kind: a.action, target: a.target } }] })),
    ] } };
}
