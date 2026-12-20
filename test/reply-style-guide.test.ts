import { describe, expect, it } from 'vitest';

import {
  parseReplyStyleGuideConfig,
  renderBotmuxSendSkill,
  renderFullSendSkillTemplate,
  readSendReference,
  SEND_SKILL_SESSION_LOADER,
} from '../src/skills/reply-style-guide.js';

function env(style: unknown): Record<string, string | undefined> {
  return { BOTMUX_REPLY_STYLE: JSON.stringify(style) };
}

describe('session-scoped botmux-send reply style guide', () => {
  it('defaults both recipes and semantic layouts on', () => {
    const guide = renderBotmuxSendSkill({});
    expect(guide).toContain('可选排版配方（参考，不是强制模板）');
    expect(guide).toContain('结果摘要');
    expect(guide).toContain('方案对比');
    expect(guide).toContain('可选语义卡头：`--layout`');
    expect(guide).toContain('`--layout result`');
    expect(guide).toContain('`--layout handoff`');
    expect(guide).toContain('单句确认、简短状态和无实质进展的消息不要加卡头');
    expect(guide).toContain('这一行只写纯文字，不放内联 @、链接或其它 Markdown 语法');
    expect(readSendReference('flags.md', {})).toContain('--layout <result\\|progress\\|risk\\|blocked\\|handoff>');
  });

  it('removes the five-recipe section and all of its selection signals', () => {
    const guide = renderBotmuxSendSkill(env({ recipes: false }));
    for (const shippedRecipeText of [
      '可选排版配方',
      '结果摘要',
      '方案对比',
      '风险 / 待确认',
      '交接说明',
      '对不上这五类时',
    ]) {
      expect(guide).not.toContain(shippedRecipeText);
    }
    // The independently enabled layout guide remains available.
    expect(guide).toContain('可选语义卡头：`--layout`');
  });

  it('uses a nonblank recipePrompt as a replacement, not an addendum', () => {
    const guide = renderBotmuxSendSkill(env({
      recipes: true,
      recipePrompt: '### 团队写作约定\n\n先给一句结论，再列证据。',
    }));
    expect(guide).toContain('### 团队写作约定');
    expect(guide).toContain('先给一句结论，再列证据。');
    expect(guide).not.toContain('可选排版配方（参考，不是强制模板）');
    expect(guide).not.toContain('结果摘要');
    expect(guide).not.toContain('方案对比');
  });

  it('ignores recipePrompt while recipes are disabled', () => {
    const guide = renderBotmuxSendSkill(env({
      recipes: false,
      recipePrompt: 'THIS MUST NOT APPEAR',
    }));
    expect(guide).not.toContain('THIS MUST NOT APPEAR');
  });

  it('removes every factory --layout mention while layout is disabled', () => {
    const guide = renderBotmuxSendSkill(env({ layout: false }));
    expect(guide).not.toContain('--layout');
    expect(guide).toContain('可选排版配方');
  });

  it('removes conflicting custom --layout lines while preserving other custom recipes', () => {
    const guide = renderBotmuxSendSkill(env({
      layout: false,
      recipePrompt: [
        '### 团队写作约定',
        '先说结论。',
        '关键结果请用 `--layout result`。',
        '证据放在结论后。',
      ].join('\n'),
    }));
    expect(guide).not.toContain('--layout');
    expect(guide).toContain('### 团队写作约定');
    expect(guide).toContain('先说结论。');
    expect(guide).toContain('证据放在结论后。');
    expect(guide).not.toContain('关键结果请用');
  });

  it('fails soft to factory defaults for malformed JSON', () => {
    expect(parseReplyStyleGuideConfig('{oops')).toEqual({});
    const guide = renderBotmuxSendSkill({ BOTMUX_REPLY_STYLE: '{oops' });
    expect(guide).toContain('可选排版配方');
    expect(guide).toContain('--layout result');
  });

  it('keeps the when-to-send and do-not-send decision list in the resident guide', () => {
    const guide = renderBotmuxSendSkill({});
    for (const marker of [
      '## 什么时候用',
      '## 什么时候不用',
      '纯粹的代码操作',
      '给自己看的分析笔记',
      '中间过程的调试输出',
    ]) {
      expect(guide).toContain(marker);
    }
  });

  it('renders the full export template with layout and XPI gating but no resource index', () => {
    const tpl = renderFullSendSkillTemplate({ BOTMUX_XPI_ENABLED: 'false' });
    expect(tpl).toContain('可选语义卡头：`--layout`');
    expect(tpl).toContain('## 什么时候不用');
    expect(tpl).not.toContain('## 按需查阅');
    expect(tpl).not.toContain('对方正在执行任务时');
    expect(tpl).not.toContain('--as independent');
    // The gated section's successor still survives the cut.
    expect(tpl).toContain('### 引用串联（普通群）');
  });

  it('inserts the --layout parameter row into the send flags table, not the card-patch table', () => {
    const tpl = renderFullSendSkillTemplate({ BOTMUX_XPI_ENABLED: 'false' });
    const layoutRow = '| `--layout <result\\|progress\\|risk\\|blocked\\|handoff>` | 可选语义卡头；只用于关键节点 |';
    expect(tpl.split(layoutRow).length - 1).toBe(1);
    const flagsStart = tpl.indexOf('\n## 参数');
    expect(flagsStart).toBeGreaterThan(0);
    expect(tpl.indexOf(layoutRow)).toBeGreaterThan(flagsStart);
    // Everything before the send flags section (including the card patch table)
    // must not carry the row.
    expect(tpl.slice(0, flagsStart)).not.toContain(layoutRow);
  });

  it('drops the factory recipe block from the full export when recipes are disabled', () => {
    const tpl = renderFullSendSkillTemplate({
      BOTMUX_XPI_ENABLED: 'false',
      BOTMUX_REPLY_STYLE: JSON.stringify({ recipes: false }),
    });
    expect(tpl).not.toContain('可选排版配方');
    expect(tpl).not.toContain('结果摘要');
    // The layout chapter is independent of recipes and stays.
    expect(tpl).toContain('可选语义卡头');
  });

  it('replaces factory recipes with a custom recipePrompt in the full export', () => {
    const tpl = renderFullSendSkillTemplate({
      BOTMUX_XPI_ENABLED: 'false',
      BOTMUX_REPLY_STYLE: JSON.stringify({ recipePrompt: '### 团队写作约定\n\n先给结论，再列证据。' }),
    });
    expect(tpl).toContain('团队写作约定');
    expect(tpl).toContain('先给结论');
    expect(tpl).not.toContain('可选排版配方（参考，不是强制模板）');
    expect(tpl).not.toContain('结果摘要');
  });

  it('keeps the --as section in the full export when XPI is enabled', () => {
    const tpl = renderFullSendSkillTemplate({ BOTMUX_XPI_ENABLED: 'true' });
    expect(tpl).toContain('对方正在执行任务时');
    expect(tpl).toContain('--as independent');
  });

  it('omits layout chapter and row from the full export when layout is disabled', () => {
    const tpl = renderFullSendSkillTemplate({
      BOTMUX_XPI_ENABLED: 'false',
      BOTMUX_REPLY_STYLE: JSON.stringify({ layout: false }),
    });
    expect(tpl).not.toContain('可选语义卡头');
    expect(tpl).not.toContain('--layout');
  });

  it('ships a stable loader that delegates to the session-scoped command', () => {
    expect(SEND_SKILL_SESSION_LOADER).toContain('name: botmux-send');
    expect(SEND_SKILL_SESSION_LOADER).toContain('botmux skill show botmux-send');
    expect(SEND_SKILL_SESSION_LOADER).not.toContain('结果摘要');
    expect(SEND_SKILL_SESSION_LOADER).not.toContain('--layout result');
  });
});
