import { SEND_QUICK_START, SEND_RECIPES, SEND_REFERENCES, SEND_REFERENCE_INDEX, SEND_WHEN, SEND_SKILL } from './definitions.js';
import { isCrossPrincipalInterruptionEnabled } from '../global-config.js';

/**
 * The subset of per-bot replyStyle that changes botmux-send's writing guide.
 * The worker freezes the normalized sparse object into BOTMUX_REPLY_STYLE for
 * the lifetime of a session. Keep this parser deliberately fail-soft: a stale
 * or hand-written env value must never make `botmux skill show` unusable.
 */
export interface ReplyStyleGuideConfig {
  recipes?: boolean;
  layout?: boolean;
  theme?: 'default' | 'minimal' | 'vivid';
  recipePrompt?: string;
  layoutColors?: Record<string, string>;
  layoutTags?: Record<string, string>;
}

const SESSION_STYLE_ENV = 'BOTMUX_REPLY_STYLE';

/** Bounds of the `--as` section, dropped from the rendered guide while the
 *  experimental cross-principal isolation switch is off (the default). Without
 *  isolation a message is never staged, so `--as` classifies nothing and the
 *  two buttons it describes never appear — documenting it would send agents
 *  after a flag with no effect. The end anchor is the heading that follows it. */
const XPI_AS_SECTION_START = '### 对方正在执行任务时：`--as`';
const XPI_AS_SECTION_END = '### 引用串联（普通群）';

/** Bounds of the optional recipe block in the monolithic skill; the attention
 *  heading is the end anchor that follows it. */
const RECIPE_SECTION_START = '### 可选排版配方（参考，不是强制模板）';
const ATTENTION_HEADING = '## 卡住了需要人介入：`--attention`';

const LAYOUT_GUIDE = `### 可选语义卡头：\`--layout\`

\`--layout\` 只在对用户有明确意义的关键节点使用，不是每条回复的固定外壳。单句确认、简短状态和无实质进展的消息不要加卡头。

| 关键节点 | 参数 |
|---|---|
| 完成并交付结果 | \`--layout result\` |
| 长任务到达值得同步的里程碑 | \`--layout progress\` |
| 有风险或需要用户拍板 | \`--layout risk\` |
| 任务失败或被硬阻塞、需要人介入 | \`--layout blocked\`（遇到需要人介入的阻碍时加 \`--attention\`） |
| 真正把任务交给下一个 Agent 或人 | \`--layout handoff\` |

例：\`botmux send --response-kind final --layout result --mention-back "已交付，验证全绿。"\`。卡头表达语义，正文仍是自由 Markdown；不要根据正文自行猜测档位，也不要为了颜色而套壳。若正文有 H1/H2，第一个会进入卡头标题，因此这一行只写纯文字，不放内联 @、链接或其它 Markdown 语法。`;

/** Stable content written to shared/native skill directories. */
export const SEND_SKILL_SESSION_LOADER = `---
name: botmux-send
description: 向飞书话题发送消息。复杂排版、附件、卡片、@mention、跨群发布或 --attention 前必须先读取当前会话的完整指南。
---

# botmux-send — 读取当前会话指南

这个入口只是稳定的共享加载器，不包含任何 Bot 的个性化配置。首次使用前，必须在当前 botmux 会话的 shell 中运行：

\`\`\`bash
botmux skill show botmux-send
\`\`\`

命令输出的完整 SKILL.md 才是当前会话的权威指南；按它执行，不要从这个加载器猜测排版配方或卡头开关。
`;

export function parseReplyStyleGuideConfig(
  raw: string | undefined,
): ReplyStyleGuideConfig {
  if (!raw?.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as ReplyStyleGuideConfig;
  } catch {
    return {};
  }
}

function replaceBetween(source: string, start: string, end: string, replacement: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  if (from < 0 || to < 0) return source;
  const before = source.slice(0, from).trimEnd();
  const after = source.slice(to).trimStart();
  return replacement.trim()
    ? `${before}\n\n${replacement.trim()}\n\n${after}`
    : `${before}\n\n${after}`;
}

function addLayoutParameterRow(source: string): string {
  const anchor = '| \`--session-id <id>\` | 手动指定 session（通常自动推断，不需要传） |';
  const row = '| \`--layout <result\\|progress\\|risk\\|blocked\\|handoff>\` | 可选语义卡头；只用于关键节点 |';
  if (!source.includes(anchor)) return source;
  // The same --session-id row exists earlier in the card-patch parameter table
  // inside the full skill. Scope the insertion to the main `botmux send` flags
  // table (the `## 参数` section); a bare replace() would hit card patch first.
  const heading = /(?:^|\n)## 参数\s*\n/.exec(source);
  const scopeStart = heading ? heading.index + heading[0].length : 0;
  const anchorAt = source.indexOf(anchor, scopeStart);
  if (anchorAt < 0) return source;
  return source.slice(0, anchorAt) + row + '\n' + source.slice(anchorAt);
}

/**
 * A custom recipe remains authoritative, except that it cannot advertise a
 * runtime capability the bot owner explicitly disabled. Drop only conflicting
 * lines so unrelated custom guidance survives and the rendered guide contains
 * no misleading layout invocation.
 */
function customRecipeForLayoutGate(source: string, layoutEnabled: boolean): string {
  if (layoutEnabled || !source.includes('--layout')) return source;
  return source
    .split('\n')
    .filter(line => !line.includes('--layout'))
    .join('\n')
    .trim();
}

/**
 * Render the factory botmux-send guide for one session. User-overridden skill
 * bodies bypass this function at the caller, preserving customization priority.
 */
export function renderBotmuxSendSkill(
  env: Record<string, string | undefined> = process.env,
): string {
  const style = parseReplyStyleGuideConfig(env[SESSION_STYLE_ENV]);
  const recipesEnabled = style.recipes !== false;
  const layoutEnabled = style.layout !== false;

  const custom = typeof style.recipePrompt === 'string' ? style.recipePrompt.trim() : '';
  const recipe = custom ? customRecipeForLayoutGate(custom, layoutEnabled) : SEND_RECIPES;
  // Capability hints do not prove delivery (the daemon checks live policy).
  const supported = env.BOTMUX_CODEX_COMMENTARY_SUPPORTED === '1'
    || env.BOTMUX_ANTIGRAVITY_COMMENTARY_SUPPORTED === '1';
  const progress = supported
    ? '本会话支持将公开进展（commentary）更新到工作卡。用简短的公开说明写已确认的结果和下一步，无需主动发卡。以本轮展示设置为准。'
    : '需要主动同步时，仅在取得重要结论或遇到阻碍时汇报。';
  return [
    SEND_QUICK_START,
    SEND_WHEN,
    '## 中途进展\n\n' + progress + '已在工作卡展示的进展不要再单发。未开启自动展示且需要主动汇报时用 \`botmux send --response-kind progress --no-mention\` 加正文。不要转发内部推理、工具日志或心跳。进展不替代最终交付。',
    recipesEnabled ? recipe : '',
    layoutEnabled ? LAYOUT_GUIDE : '',
    SEND_REFERENCE_INDEX,
  ].filter(Boolean).join('\n\n') + '\n';
}

/**
 * Render the complete self-contained factory template for
 * `botmux customize skill show botmux-send`. Every section is inlined (there is
 * deliberately no virtual `skill read` index: once the exported body is saved
 * as an override, factory resources are no longer addressable). It applies the
 * same full-text transformations the session renderer used to apply to the
 * monolithic guide — recipe removal/replacement, the semantic-layout chapter
 * plus its parameter row, and the XPI `--as` gating — so an export → override
 * round-trip preserves the effective guide.
 */
export function renderFullSendSkillTemplate(
  env: Record<string, string | undefined> = process.env,
): string {
  const style = parseReplyStyleGuideConfig(env[SESSION_STYLE_ENV]);
  const recipesEnabled = style.recipes !== false;
  const layoutEnabled = style.layout !== false;
  const customRecipe = typeof style.recipePrompt === 'string' ? style.recipePrompt.trim() : '';

  // Mirror the monolithic renderer's recipe decision on the full body: keep the
  // factory recipes, replace them with a custom prompt, or drop the block.
  let recipeSection = '';
  if (recipesEnabled) {
    if (customRecipe) {
      recipeSection = customRecipeForLayoutGate(customRecipe, layoutEnabled);
    } else {
      const from = SEND_SKILL.indexOf(RECIPE_SECTION_START);
      const to = SEND_SKILL.indexOf(ATTENTION_HEADING, from + RECIPE_SECTION_START.length);
      recipeSection = from >= 0 && to >= 0 ? SEND_SKILL.slice(from, to).trim() : SEND_RECIPES;
    }
  }
  const recipeAndLayout = [recipeSection, layoutEnabled ? LAYOUT_GUIDE : ''].filter(Boolean).join('\n\n');
  let rendered = replaceBetween(SEND_SKILL, RECIPE_SECTION_START, ATTENTION_HEADING, recipeAndLayout);

  if (!isCrossPrincipalInterruptionEnabled(env)) {
    rendered = replaceBetween(rendered, XPI_AS_SECTION_START, XPI_AS_SECTION_END, '');
  }
  if (layoutEnabled) rendered = addLayoutParameterRow(rendered);
  return rendered.endsWith('\n') ? rendered : `${rendered}\n`;
}

/** Only factory resources are addressable. No user path is opened on disk. */
export function readSendReference(path: string, env: Record<string, string | undefined>): string | undefined {
  if (!Object.hasOwn(SEND_REFERENCES, path)) return undefined;
  const [, body] = SEND_REFERENCES[path as keyof typeof SEND_REFERENCES];
  if (path === 'routing.md' && !isCrossPrincipalInterruptionEnabled()) {
    return replaceBetween(body, XPI_AS_SECTION_START, XPI_AS_SECTION_END, '');
  }
  if (path === 'flags.md' && parseReplyStyleGuideConfig(env[SESSION_STYLE_ENV]).layout !== false) {
    return addLayoutParameterRow(body);
  }
  return body;
}
