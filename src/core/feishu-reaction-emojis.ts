/**
 * Browser-safe catalog of verified Feishu / Lark IM message reaction emoji codes.
 *
 * Every `code` in this catalog is verified verbatim (exact case) against the
 * official Feishu Open Platform `im-v1/message-reaction/emojis-introduce`
 * specification so callers never trigger Feishu error `231001` due to guessed
 * or wrong-case `emoji_type` values.
 *
 * Every code also satisfies both the personal-substitute regex
 * (`/^[A-Za-z0-9_]{1,128}$/`) and the bot-defaults regex
 * (`/^[A-Za-z][A-Za-z0-9_-]{0,127}$/`).
 */

export type FeishuReactionEmojiRole = 'processing' | 'done';

export interface FeishuReactionEmojiEntry {
  readonly code: string;
  readonly zh: string;
  readonly en: string;
  readonly glyph?: string;
  readonly roles?: readonly FeishuReactionEmojiRole[];
}

export const FEISHU_REACTION_DOCS_BASE_URL =
  'https://open.feishu.cn/document/server-docs/im-v1/message-reaction/emojis-introduce';

export function feishuReactionDocsUrl(locale: 'zh' | 'en' = 'zh'): string {
  return `${FEISHU_REACTION_DOCS_BASE_URL}?lang=${locale === 'en' ? 'en-US' : 'zh-CN'}`;
}

export const FEISHU_REACTION_EMOJIS: readonly FeishuReactionEmojiEntry[] = [
  // Processing-oriented recommendations
  { code: 'Get', zh: '收到', en: 'Got it', glyph: '🙋', roles: ['processing'] },
  { code: 'OnIt', zh: '处理中', en: 'On it', glyph: '🏃', roles: ['processing'] },
  { code: 'GoGoGo', zh: '冲鸭', en: 'Go go go', glyph: '🚀', roles: ['processing'] },
  { code: 'Typing', zh: '输入中', en: 'Typing', glyph: '⌨️', roles: ['processing'] },
  { code: 'OK', zh: '好的', en: 'OK', glyph: '👌', roles: ['processing', 'done'] },
  { code: 'SALUTE', zh: '敬礼', en: 'Salute', glyph: '🫡', roles: ['processing'] },
  { code: 'OneSecond', zh: '稍等', en: 'One second', glyph: '⏳', roles: ['processing'] },

  // Done-oriented recommendations
  { code: 'DONE', zh: '完成', en: 'Done', glyph: '✅', roles: ['done'] },
  { code: 'THUMBSUP', zh: '赞', en: 'Thumbs up', glyph: '👍', roles: ['done'] },
  { code: 'CheckMark', zh: '打勾', en: 'Check mark', glyph: '✔️', roles: ['done'] },
  { code: 'THANKS', zh: '感谢', en: 'Thanks', glyph: '🙏', roles: ['done'] },
  { code: 'APPLAUSE', zh: '鼓掌', en: 'Applause', glyph: '👏', roles: ['done'] },
  { code: 'LGTM', zh: '通过 / LGTM', en: 'LGTM', glyph: '🎯', roles: ['done'] },
  { code: 'PARTY', zh: '撒花', en: 'Party', glyph: '🎉', roles: ['done'] },

  // Common workplace reactions
  { code: 'JIAYI', zh: '+1', en: '+1', glyph: '➕' },
  { code: 'MUSCLE', zh: '加油', en: 'Muscle', glyph: '💪' },
  { code: 'HEART', zh: '爱心', en: 'Heart', glyph: '❤️' },
  { code: 'FINGERHEART', zh: '比心', en: 'Finger heart', glyph: '🫰' },
  { code: 'SMILE', zh: '微笑', en: 'Smile', glyph: '😊' },
  { code: 'LAUGH', zh: '大笑', en: 'Laugh', glyph: '😄' },
  { code: 'JOYFUL', zh: '开心', en: 'Joyful', glyph: '😁' },
  { code: 'LOL', zh: '笑哭', en: 'LOL', glyph: '😂' },
  { code: 'WINK', zh: '眨眼', en: 'Wink', glyph: '😉' },
  { code: 'THINKING', zh: '思考', en: 'Thinking', glyph: '🤔' },
  { code: 'CLAP', zh: '拍手', en: 'Clap', glyph: '👏' },
  { code: 'PRAISE', zh: '厉害', en: 'Praise', glyph: '🤩' },
  { code: 'STRIVE', zh: '奋斗', en: 'Strive', glyph: '😤' },
  { code: 'FISTBUMP', zh: '碰拳', en: 'Fist bump', glyph: '🤜' },
  { code: 'HIGHFIVE', zh: '击掌', en: 'High five', glyph: '🙌' },
  { code: 'WAVE', zh: '挥手', en: 'Wave', glyph: '👋' },
  { code: 'YEAH', zh: '耶', en: 'Yeah', glyph: '✌️' },
  { code: 'Fire', zh: '火', en: 'Fire', glyph: '🔥' },
  { code: 'Hundred', zh: '满分', en: '100', glyph: '💯' },
  { code: 'Trophy', zh: '奖杯', en: 'Trophy', glyph: '🏆' },
  { code: 'Pin', zh: '标记', en: 'Pin', glyph: '📌' },
  { code: 'Alarm', zh: '提醒', en: 'Alarm', glyph: '⏰' },
  { code: 'Coffee', zh: '咖啡', en: 'Coffee', glyph: '☕' },
  { code: 'Yes', zh: '是', en: 'Yes', glyph: '👍' },
  { code: 'No', zh: '否', en: 'No', glyph: '🚫' },
  { code: 'CrossMark', zh: '叉号', en: 'Cross mark', glyph: '❌' },
  { code: 'ERROR', zh: '呃 / 黑线', en: 'Errr', glyph: '😅' },
  { code: 'GLANCE', zh: '偷看 / 瞟一眼', en: 'Glance', glyph: '😒' },
  { code: 'ThumbsDown', zh: '踩', en: 'Thumbs down', glyph: '👎' },
  { code: 'AWESOMEN', zh: '太棒了', en: 'Awesome', glyph: '😎' },
  { code: 'FIREWORKS', zh: '烟花', en: 'Fireworks', glyph: '🎆' },
  { code: 'ROSE', zh: '玫瑰', en: 'Rose', glyph: '🌹' },
  { code: 'GIFT', zh: '礼物', en: 'Gift', glyph: '🎁' },
  { code: 'SaluteFace', zh: '致敬', en: 'Saluting face', glyph: '🫡' },
  { code: 'ThanksFace', zh: '谢谢', en: 'Thankful face', glyph: '🥹' },
  { code: 'Partying', zh: '庆祝', en: 'Partying face', glyph: '🥳' },
] as const;

const BY_EXACT_CODE = new Map<string, FeishuReactionEmojiEntry>(
  FEISHU_REACTION_EMOJIS.map(entry => [entry.code, entry]),
);

const BY_LOWER_CODE = new Map<string, FeishuReactionEmojiEntry>(
  FEISHU_REACTION_EMOJIS.map(entry => [entry.code.toLowerCase(), entry]),
);

const RECOMMENDED_CODES_BY_ROLE: Record<FeishuReactionEmojiRole, readonly string[]> = {
  processing: ['Get', 'OnIt', 'GoGoGo', 'Typing', 'OK', 'SALUTE', 'OneSecond'],
  done: ['DONE', 'THUMBSUP', 'CheckMark', 'OK', 'THANKS', 'APPLAUSE', 'LGTM', 'PARTY'],
};

const RECOMMENDED_BY_ROLE: Record<FeishuReactionEmojiRole, readonly FeishuReactionEmojiEntry[]> = {
  processing: RECOMMENDED_CODES_BY_ROLE.processing
    .map(code => BY_EXACT_CODE.get(code))
    .filter((entry): entry is FeishuReactionEmojiEntry => entry !== undefined),
  done: RECOMMENDED_CODES_BY_ROLE.done
    .map(code => BY_EXACT_CODE.get(code))
    .filter((entry): entry is FeishuReactionEmojiEntry => entry !== undefined),
};

/** Exact, case-sensitive lookup against the built-in Feishu reaction emoji catalog. */
export function lookupFeishuReactionEmoji(code: string): FeishuReactionEmojiEntry | undefined {
  const trimmed = code.trim();
  if (!trimmed) return undefined;
  return BY_EXACT_CODE.get(trimmed);
}

/**
 * When a code misses exact lookup, check whether it matches a built-in Feishu
 * emoji code case-insensitively and return the canonical entry for one-click
 * correction. Returns `undefined` when the input already matches exact case or
 * is not in the built-in catalog.
 */
export function suggestFeishuReactionEmojiCase(code: string): FeishuReactionEmojiEntry | undefined {
  const trimmed = code.trim();
  if (!trimmed || BY_EXACT_CODE.has(trimmed)) return undefined;
  return BY_LOWER_CODE.get(trimmed.toLowerCase());
}

/** Ordered quick-pick recommendations for the given reaction lifecycle stage. */
export function getRecommendedFeishuReactionEmojis(
  role: FeishuReactionEmojiRole,
): readonly FeishuReactionEmojiEntry[] {
  return RECOMMENDED_BY_ROLE[role];
}

export function feishuReactionEmojiLabel(
  entry: FeishuReactionEmojiEntry,
  locale: 'zh' | 'en',
): string {
  return locale === 'en' ? entry.en : entry.zh;
}
