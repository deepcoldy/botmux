export interface CoordinatorMention { open_id: string; name: string }

export function coordinatorTopicMentions(input: {
  silent: boolean;
  knownBotOpenIds: ReadonlySet<string>;
  /** 秘书 v2 已开启绑定主人的窄例外；其他真人仍一律剥除。 */
  allowedHumanOpenIds?: ReadonlySet<string>;
  mentions: CoordinatorMention[];
  text: string;
  card?: Record<string, unknown>;
}): { text: string; card?: Record<string, unknown>; mentions: CoordinatorMention[]; muteAddressing: boolean;
  /** 被去掉的 @（open_id），调用方据此提示，不能静默。 */
  dropped: string[] } {
  if (!input.silent) return { ...input, muteAddressing: false, dropped: [] };
  const dropped = new Set<string>();
  const keep = (id: string): boolean => {
    if (input.knownBotOpenIds.has(id) || input.allowedHumanOpenIds?.has(id)) return true;
    dropped.add(id);
    return false;
  };
  const mentions = input.mentions.filter(mention => keep(mention.open_id));
  const silence = (text: string): string => text.replace(/<at\b([^>]*?)(?:\/>|>([\s\S]*?)<\/at\s*>)/gi,
    (tag, attributes: string, label?: string) => {
      const id = attributes.match(/\b(?:id|user_id)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      if (!id) dropped.add(label?.trim() || tag);
      return id && keep(id[1] ?? id[2] ?? id[3]) ? tag : label ?? '';
    });
  const scrub = (value: unknown, key = ''): unknown => {
    if (typeof value === 'string') return ['content', 'text', 'title'].includes(key) ? silence(value) : value;
    if (Array.isArray(value)) return value.map(child => scrub(child));
    if (!value || typeof value !== 'object') return value;
    const node = value as Record<string, unknown>;
    const atId = node.user_id ?? node.id;
    if (node.tag === 'at' && (atId === undefined || atId === null || atId === ''
      ? (dropped.add(typeof node.user_name === 'string' && node.user_name ? node.user_name : '<at>'), true)
      : !keep(String(atId)))) {
      return { tag: 'plain_text', content: typeof node.user_name === 'string' ? node.user_name : '' };
    }
    return Object.fromEntries(Object.entries(node).map(([property, child]) => [property, scrub(child, property)]));
  };
  const text = silence(input.text);
  const card = input.card ? scrub(input.card) as Record<string, unknown> : undefined;
  return { text, mentions, muteAddressing: true, dropped: [...dropped], ...(card ? { card } : {}) };
}

/**
 * 秘书话题里的 @ 过滤：先按本机已知 Bot 判；有被去掉的，再查本群 Bot 成员名单补判一次
 * （跨机 Bot 不在本机 cross-ref 里，但它们不是真人）。名单拿不到时维持原判。
 */
export async function resolveCoordinatorTopicMentions(input: {
  silent: boolean;
  knownBotOpenIds: Iterable<string>;
  allowedHumanOpenIds?: ReadonlySet<string>;
  mentions: CoordinatorMention[];
  text: string;
  card?: Record<string, unknown>;
  listChatBotOpenIds(): Promise<string[]>;
}): Promise<ReturnType<typeof coordinatorTopicMentions>> {
  const { listChatBotOpenIds, knownBotOpenIds, ...rest } = input;
  const known = new Set(knownBotOpenIds);
  const first = coordinatorTopicMentions({ ...rest, knownBotOpenIds: known });
  if (!first.dropped.length) return first;
  let memberBots: string[];
  try { memberBots = await listChatBotOpenIds(); } catch { return first; }
  if (!memberBots.some(id => first.dropped.includes(id))) return first;
  return coordinatorTopicMentions({ ...rest, knownBotOpenIds: new Set([...known, ...memberBots]) });
}

/** 给调用方的提示：去掉了谁、为什么。没有去掉时返回 undefined。 */
export function droppedTopicMentionsNotice(dropped: string[], mentions: CoordinatorMention[]): string | undefined {
  if (!dropped.length) return undefined;
  const label = (id: string) => mentions.find(mention => mention.open_id === id)?.name || id;
  return `botmux send: 本话题里只 @ 本群的 Bot，不 @ 真人；已去掉这些 @：${dropped.map(label).join('、')}。`
    + '如果对方其实是 Bot，说明它不在本群 Bot 名单里，先确认它在群里；需要提醒真人时交给程序的待办通知。';
}
