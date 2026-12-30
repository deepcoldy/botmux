import { describe, expect, it } from 'vitest';
import { personalReplyPayloads } from '../src/core/personal-substitute-card.js';

const signature = 'AI 合成回答';
const summary = '# 检查结果\n\n**已完成**，请保留备份。';
const table = '| 项目 | 结果 |\n| --- | --- |\n| 状态 | 正常 |';
const details = '- [报告](https://example.org/report)\n\n' + table + '\n\n~~~js\nconst ok = true;\n~~~';

function card(text: string, footer = signature) {
  const payload = personalReplyPayloads('card', text, footer, '示例').next().value!;
  expect(payload.msg_type).toBe('interactive');
  const value = JSON.parse(payload.content);
  expect(value.schema).toBe('2.0');
  expect(value.config).toEqual({ width_mode: 'fill' });
  expect(value.header).toBeUndefined();
  return value.body.elements;
}

describe('static personal reply layout', () => {
  it('keeps the heading in the body and one grey signature below the rule', () => {
    const elements = card(summary + '\n\n' + signature);
    expect(elements).toEqual([
      { tag: 'markdown', content: '检查结果', text_size: 'heading-2' },
      { tag: 'markdown', content: '**已完成**，请保留备份。' }, { tag: 'hr' },
      { tag: 'markdown', text_size: 'notation', content: "<font color='grey'>" + signature + '</font>' },
    ]);
    expect(card(summary, '')).toEqual(elements.slice(0, 2));
    expect(card(summary + '\n\n> ' + signature + '\n' + signature + '\n' + signature)).toEqual(card(summary));
  });

  it.each(['<!-- detail -->', '# 详细排查', '## 详细过程', '### 详细证据', '## 证据明细', '## 排查依据',
    '## 详细说明', '## 排查过程', '## 排查明细', '## 排查详情', '## 原始日志', '## 日志样本', '## 变更明细',
    '## 附录', '## Details', '# Evidence', '### Appendix'])('folds only the details at %s', heading => {
    const elements = card([summary, heading, details].join('\n'));
    expect(elements.map(el => el.tag)).toEqual(['markdown', 'markdown', 'collapsible_panel', 'hr', 'markdown']);
    expect(elements[0].content).toBe('检查结果');
    expect(elements[2]).toMatchObject({ expanded: false, background_color: 'grey-50',
      border: { color: expect.any(String), corner_radius: expect.any(String) },
      header: { title: { tag: 'plain_text', content: heading.startsWith('#') ? heading.split(' ')[1] : expect.any(String) } },
      elements: [{ tag: 'markdown', content: expect.stringContaining('1. **项目**：状态 · **结果**：正常') }] });
    expect(elements[2].elements[0].content).toContain('[报告](https://example.org/report)');
    expect(elements[2].elements[0].content).toContain('~~~js\nconst ok = true;\n~~~');
    expect(JSON.stringify(elements).split('检查结果')).toHaveLength(2);
  });

  it('keeps later warnings visible and preserves headings in the Markdown fallback', () => {
    const text = [summary, '## Details', details, '### 关键提醒\n请保留备份。'].join('\n');
    expect(card(text)[3].content).toContain('**关键提醒**');
    const [post] = personalReplyPayloads('post', text, signature);
    const rows = JSON.parse(post.content).zh_cn.content;
    expect(rows[0][0].text).toContain('**检查结果**');
    expect(rows[0][0].text).toContain('**Details**');
    expect(rows[0][0].text).toContain('**结果**：正常');
    expect(rows[0][0].text).not.toMatch(/\| --- |^#/m);
    expect(rows[1]).toEqual([{ tag: 'md', text: '> ' + signature }]);
  });

  it('keeps a named section following a marker intact and leaves the next conclusion visible', () => {
    const body = '## 步骤一\n先检查\n## 步骤二\n再确认';
    const warning = '## 关键提醒\n保存记录';
    const elements = card([summary, '<!-- detail -->', body, warning].join('\n'), '');
    expect(elements[2].elements[0].content).toMatch(/\*\*步骤一\*\*[\s\S]*先检查[\s\S]*\*\*步骤二\*\*[\s\S]*再确认/);
    expect(elements[3]).toMatchObject({ text_size: 'heading-2', content: '关键提醒' });
    expect(elements[4].content).toBe('保存记录');
  });

  it.each(['长句'.repeat(3500), '正文\n## 证据', '## 详情\n没有前言', '正文\n#### Details\n不折叠',
    '例子\n~~~~md\n## Details\n~~~\n<!-- detail -->\n~~~~', '示例\n\n    ## 详细证据\n    正文',
    '示例\n> ## Details\n> 引用\n\n- 清单\n  ### 附录\n  子项',
    '语法\n```md\n<!-- detail -->\n## 附录\n```'])('leaves non-boundaries in one complete block %#', text => {
    const elements = card(text, '');
    expect(elements.every(el => el.tag === 'markdown')).toBe(true);
    if (text.includes('~~~') || text.includes('```') || text.includes('    ##') || text.length > 1000) {
      expect(elements).toEqual([{ tag: 'markdown', content: text }]);
    }
  });

  it('keeps only the final display content on all transports and renders a literal bot name', () => {
    const answer = '<think>hidden</think><tool_result>trace</tool_result>**答案**\n'
      + '<at id=all>someone</at> <button>标签</button><form><img src="x"></form>'
      + '<interactive_container><select_static\n callback="private"></select_static></interactive_container>'
      + '<tool_call\n name="private">trace</tool_call>![图](https://example.org/x) [报告](https://example.org/r)';
    const payloads = [...personalReplyPayloads('card', answer, 'AI @{{bot}}', '示例')];
    expect(payloads.map(p => p.msg_type)).toEqual(['interactive', 'post', 'text']);
    for (const { content } of payloads) {
      expect(content).not.toMatch(/hidden|trace|private|<\/?(?:at|button|form|img|select_static|interactive_container)\b|!\[|callback|streaming/);
      expect(content).toContain('[报告](https://example.org/r)');
      expect(content).toContain('**答案**');
      expect(content.split('AI @示例')).toHaveLength(2);
    }
  });

  it('renders static tables up to the fourth with no additional rows hidden on mobile', () => {
    const wide = '| A | B | C | D | E |\n| --- | --- | --- | --- | --- |\n| a | b | c | d | `e` |';
    const tall = table + '\n| 运行 | 成功 |'.repeat(10);
    const narrow = table.replace('正常', '`a|b`');
    const answer = ['# 结论', '**说明：**正文', '## 指标', '### 结果', ...Array(5).fill(narrow), wide, tall].join('\n\n');
    const [interactive, post, text] = [...personalReplyPayloads('card', answer, signature)];
    const elements = JSON.parse(interactive.content).body.elements;
    const tables = elements.filter(el => el.tag === 'table');
    expect(tables).toHaveLength(4);
    expect(tables[0]).toMatchObject({ row_height: 'auto', page_size: 1, columns: [
      { name: 'c0', display_name: '项目' }, { name: 'c1', display_name: '结果' },
    ], rows: [{ c0: '状态', c1: '`a|b`' }] });
    expect(elements[0]).toMatchObject({ text_size: 'heading-2', content: '结论' });
    for (const content of [interactive.content, post.content, text.content]) {
      expect(content).not.toContain('| ---');
      expect(content.split('`a|b`')).toHaveLength(6);
      expect(content.split('成功')).toHaveLength(11);
      expect(content).toContain('`e`');
      expect(content).toContain('**说明**：正文');
    }
    for (const content of [interactive.content, post.content]) {
      expect(content).toContain('**结果**：`a|b`');
      expect(content).toContain('**E**：`e`');
      expect(content).toContain('**结果**');
    }
    expect(JSON.parse(text.content).text).toMatch(/^结论\n\n/);
    expect(JSON.parse(text.content).text).toContain('E：`e`');
    for (const only of [wide, tall]) expect(card(only)[0].content).not.toContain('| ---');
  });

  it('keeps code bytes and nested heading labels in fallback lists', () => {
    const text = '> ## 引用小节\n\n' + table.replace('正常', '`a\\|b`');
    for (const { content } of personalReplyPayloads('card', text, signature)) {
      expect(content).not.toContain('## 引用小节');
      expect(content).toContain('引用小节');
      expect(content).toContain('`a\\\\|b`');
    }
  });

  it('counts every heading, nested component and footer before selecting post', () => {
    const boundary = '结论' + '\n## Details\nline'.repeat(66) + '\n## Summary';
    expect(card(boundary, '').at(-1)).toMatchObject({ text_size: 'heading-2', content: 'Summary' });
    const [post] = personalReplyPayloads('card', boundary, signature);
    expect(post.msg_type).toBe('post');
    expect(post.content.split('line')).toHaveLength(67);
  });

  it('keeps ordinary bracketed titles, code and inline quotes, removing only complete signature lines', () => {
    const answer = ['【代码回复】保留', signature, '中间提到' + signature + '的文字', '~~~', signature, '~~~', '> ' + signature].join('\n');
    for (const payload of personalReplyPayloads('card', answer, signature)) {
      expect(payload.content).toContain('【代码回复】保留');
      expect(payload.content).toContain('中间提到' + signature + '的文字');
      expect(payload.content.split(signature)).toHaveLength(4);
    }
  });

  it('removes only prose decorations while protecting code, including the unfinished fence', () => {
    const literal = '【代示例回复】<at id=ou_example></at> **说明：**正文';
    const body = '【代某人回复】<\u200bat id="ou_fake"><\u200b/at> 正文 <at id=on_fake>显示名</at> 正常【代示例回复】\n'
      + '`' + literal + '`\n~~~\n' + literal + '\n~~~\n```md\n# 示例\n' + literal + '\n' + signature;
    for (const payload of personalReplyPayloads('card', body, signature)) {
      const visible = payload.content.replaceAll('\u200b', '');
      const expectedLiteral = payload.msg_type === 'post'
        ? '【代示例回复】&lt;at id=ou_example&gt;&lt;/at&gt; **说明：**正文'
        : literal;
      expect(visible.split(expectedLiteral)).toHaveLength(4);
      expect(visible).toContain('正文 显示名 正常【代示例回复】');
      expect(visible).not.toMatch(/ou_fake|on_fake|代某人回复/);
      expect(visible.split(signature)).toHaveLength(3); // sample + footer
      expect(visible).toContain('# 示例');
    }
  });
});
