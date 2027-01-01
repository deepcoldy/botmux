/**
 * Unit tests for src/im/lark/md-card.ts.
 *
 * Run:  pnpm vitest run test/md-card.test.ts
 *
 * Covers the two production rendering bugs that motivated the markdown-it
 * rewrite plus baseline behaviors that must not regress.
 */
import { describe, it, expect } from 'vitest';
import MarkdownIt from 'markdown-it';
import assert from 'node:assert/strict';
import { customFinalCardError } from '../src/im/lark/final-card-sections.js';
import { homedir, tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  prepareCardMarkdown,
  resolveCardMarkdownImages,
  appendReplyCardFooterToV2Card,
  buildCardBodyElements,
  buildDiffCard,
  parseUnifiedDiff,
  DIFF_PREVIEW_BUDGET_BYTES,
  buildCanonicalFinalReplyCard,
  buildImageCardElements,
  buildMarkdownCard,
  buildContextualReplyCard,
  buildReplyCardFooter,
  brandFooterSegment,
  cardUsageFooterSegment,
  formatQuotaResetCountdown,
  cardUsageRuntimeSegment,
  contextOverCompactThreshold,
  contextSharingSegment,
  createReplyCard,
  DEFAULT_BRAND_LABEL,
  extractFirstReplyCardHeading,
  normalizeLocalHomeLinks,
  REPLY_CARD_FOOTER_MARKER,
} from '../src/im/lark/md-card.js';
import type { CardUsageSnapshot } from '../src/im/lark/md-card.js';
import { extractCardContent } from '../src/im/lark/message-parser.js';

function mdElements(out: any[]): Array<{ tag: 'markdown'; content: string }> {
  return out.filter(e => e.tag === 'markdown');
}

describe('contextSharingSegment', () => {
  it.each([
    ['zh', 'on', '漏读提示：开'],
    ['zh', 'strict', '漏读提示：开（禁查历史）'],
    ['en', 'on', 'Missed-msg hint: on'],
    ['en', 'strict', 'Missed-msg hint: on (no history)'],
  ] as const)('renders %s %s with direct copy', (locale, status, expected) => {
    expect(contextSharingSegment(status, locale)).toBe(expected);
  });

  it('hides off and absent statuses in both locales', () => {
    for (const locale of ['zh', 'en'] as const) {
      expect(contextSharingSegment('off', locale)).toBeNull();
      expect(contextSharingSegment(undefined, locale)).toBeNull();
    }
  });
});

describe('reply-card layout envelope and title extraction', () => {
  it('keeps the ordinary v2 envelope identical when no header is requested', () => {
    expect(createReplyCard([{ tag: 'markdown', content: '正文' }])).toEqual({
      schema: '2.0',
      config: { update_multi: true, width_mode: 'fill' },
      body: {
        direction: 'vertical',
        elements: [{ tag: 'markdown', content: '正文' }],
      },
    });
  });

  it('puts an optional Card 2.0 header on the same canonical envelope', () => {
    const header = {
      template: 'indigo' as const,
      title: { tag: 'plain_text' as const, content: '交接 · 下一位接手发布' },
    };
    expect(createReplyCard([], header)).toMatchObject({
      schema: '2.0',
      config: { update_multi: true, width_mode: 'fill' },
      header,
      body: { direction: 'vertical', elements: [] },
    });
  });

  it('consumes only the first top-level ATX H1/H2 and preserves the rest', () => {
    const input = [
      '> # 引用标题',
      '',
      '```md',
      '# 代码里的标题',
      '```',
      '',
      '### 细节',
      '',
      '## **发布** [说明](https://example.com) `v2`',
      '',
      '正文',
      '',
      '# 第二个标题',
    ].join('\n');
    const extracted = extractFirstReplyCardHeading(input);

    expect(extracted.heading).toBe('发布 说明 v2');
    expect(extracted.markdown).not.toContain('## **发布**');
    expect(extracted.markdown).toContain('> # 引用标题');
    expect(extracted.markdown).toContain('# 代码里的标题');
    expect(extracted.markdown).toContain('### 细节');
    expect(extracted.markdown).toContain('# 第二个标题');
  });

  it('does not consume H3, setext, or an empty ATX heading', () => {
    for (const input of ['### 细节\n\n正文', '旧标题\n===\n\n正文', '#\n\n正文']) {
      expect(extractFirstReplyCardHeading(input)).toEqual({ markdown: input });
    }
  });
});

describe('buildCardBodyElements', () => {
  it.each([{ source: { url: 'https://example.invalid/problem?problemId=1&region=0' },
    title: '**literal** [label](https://example.invalid/)', description: 'quotes " and braces {}' },
    [{ url: 'https://example.invalid/path?a=1&b=2' }]])('renders a complete JSON reply as literal text without Markdown autolinks', value => {
    const input = JSON.stringify(value);
    const out = buildCardBodyElements(input);
    expect(out[0]?.text?.tag).toBe('plain_text');
    expect(JSON.parse(extractCardContent(JSON.stringify(createReplyCard(out))))).toEqual(value);
  });
  it('returns [] for empty input', () => {
    expect(buildCardBodyElements('')).toEqual([]);
  });

  it('plain text → single markdown element', () => {
    const out = buildCardBodyElements('hello world');
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ tag: 'markdown', content: 'hello world' });
  });

  it('promotes H1/H2 to standalone heading components', () => {
    const out = buildCardBodyElements('# Title\n\nbody text');
    expect(out).toEqual([
      { tag: 'markdown', element_id: 'botmux_md_h1_1', text_size: 'heading-2', content: 'Title' },
      { tag: 'markdown', content: 'body text' },
    ]);

    expect(buildCardBodyElements('## Section\n\nbody')).toEqual([
      { tag: 'markdown', element_id: 'botmux_md_h2_1', text_size: 'heading-2', content: 'Section' },
      { tag: 'markdown', content: 'body' },
    ]);
  });

  it('encodes the original ATX level and a per-card sequence in heading element ids', () => {
    // Message reads strip text_size, so the element id is the only carrier of
    // heading hierarchy that survives Lark normalization (see message-parser).
    const out = buildCardBodyElements('# 结果\n\n正文\n\n## 验证\n\n更多\n\n## 下一步\n\n尾声');
    const ids = out.filter((e: any) => e.element_id).map((e: any) => e.element_id);
    expect(ids).toEqual(['botmux_md_h1_1', 'botmux_md_h2_2', 'botmux_md_h2_3']);
  });

  it('keeps H3-H6 compact as bold markdown', () => {
    const out = buildCardBodyElements('### Detail\n\nbody text');
    expect(out).toEqual([{ tag: 'markdown', content: '**Detail**\n\nbody text' }]);
  });

  it('keeps setext headings on the compact fallback path', () => {
    const out = buildCardBodyElements('Legacy title\n===\n\nbody text');
    expect(out).toEqual([{ tag: 'markdown', content: '**Legacy title**\n\nbody text' }]);
  });

  it('keeps structured heading, prose, table, and code sections in source order', () => {
    const input = [
      '# 执行结果',
      '',
      '核心链路已验证。',
      '',
      '| 项目 | 结果 |',
      '| --- | --- |',
      '| build | pass |',
      '',
      '## 验证命令',
      '',
      '```bash',
      'bun run build',
      '```',
    ].join('\n');
    const out = buildCardBodyElements(input);

    expect(out.map(element => element.tag)).toEqual([
      'markdown', 'markdown', 'table', 'markdown', 'markdown',
    ]);
    expect(out[0]).toMatchObject({ text_size: 'heading-2', content: '执行结果' });
    expect(out[1].content).toBe('核心链路已验证。');
    expect(out[2].rows).toEqual([{ c0: 'build', c1: 'pass' }]);
    expect(out[3]).toMatchObject({ text_size: 'heading-2', content: '验证命令' });
    expect(out[4].content).toContain('```bash\nbun run build\n```');
  });

  it('bounds promoted headings and preserves overflow headings as bold text', () => {
    const input = Array.from(
      { length: 8 },
      (_, index) => `# Section ${index + 1}\n\nbody ${index + 1}`,
    ).join('\n\n');
    const out = buildCardBodyElements(input);
    const promoted = out.filter(element => element.text_size === 'heading-2');
    const rendered = mdElements(out).map(element => element.content).join('\n\n');

    expect(promoted).toHaveLength(6);
    expect(rendered).toContain('**Section 7**');
    expect(rendered).toContain('**Section 8**');
    expect(rendered).toContain('body 8');
  });

  it('does not promote heading-looking lines inside a code fence', () => {
    const out = buildCardBodyElements('```markdown\n# literal heading\n```');
    expect(out).toEqual([{
      tag: 'markdown',
      content: '```markdown\n# literal heading\n```',
    }]);
  });

  it('Bug A: code fence with no blank line before/after still emits a fenced block', () => {
    // This is the exact shape of the production bug: prose line directly
    // followed by ```ts, no blank line. The Feishu widget needs blank lines
    // around fences to recognise them.
    const input = ['是同步返回：', '```ts', 'const x = 1', '```', 'next prose'].join('\n');
    const out = buildCardBodyElements(input);
    const content = mdElements(out)[0].content;
    // Fence must be preserved as a code block.
    expect(content).toMatch(/```ts\nconst x = 1\n```/);
    // And must have a blank line before the opening fence and after the closing fence.
    expect(content).toMatch(/是同步返回：\n\n```ts/);
    expect(content).toMatch(/```\n\nnext prose/);
  });

  it('keeps blank lines inside a top-level code fence while collapsing them in prose', () => {
    const code = 'def foo():\n    return 1\n\n\ndef bar():\n    return 2';
    const input = ['Example:', '', '', '', '```python', code, '```', '', '', '', 'Done.'].join('\n');
    expect(buildCardBodyElements(input)).toEqual([{
      tag: 'markdown',
      content: `Example:\n\n\`\`\`python\n${code}\n\`\`\`\n\nDone.`,
    }]);
  });

  it('still collapses blank lines in prose that follows a code fence in an earlier element', () => {
    const input = ['```text', 'x', '```', '', '| a |', '|---|', '| 1 |', '', '- a', '', '', '', '  b'].join('\n');
    expect(buildCardBodyElements(input).at(-1)).toEqual({ tag: 'markdown', content: '- a\n\n  b' });
  });

  it('lifts a code fence out of an ordered list into its own card element', () => {
    const input = [
      '1. Read the value.',
      '2. When it is missing, run:',
      '   ```cpp',
      '   values.assign(128, 0.f);',
      '   return true;',
      '   ```',
      '3. Continue processing.',
    ].join('\n');
    expect(buildCardBodyElements(input)).toEqual([
      { tag: 'markdown', content: '1. Read the value.\n2. When it is missing, run:' },
      { tag: 'markdown', content: '```cpp\nvalues.assign(128, 0.f);\nreturn true;\n```' },
      { tag: 'markdown', content: '3. Continue processing.' },
    ]);
  });

  it.each([
    ['- Run:', '  ', '- Done.'],
    ['- Outer\n  - Run:', '    ', '  - Done.'],
    ['> Run:', '> ', '> Done.'],
    ['> - Run:', '>   ', '> - Done.'],
  ])('lifts nested fences after %s without treating code as prose', (before, prefix, after) => {
    const code = ['if (ready) {', '  execute();', '', '', '', '}', '![literal](https://example.com/image.png)', '', ''];
    const input = [before, prefix + '````text', ...code.map(line => prefix + line), prefix + '````', after].join('\n');
    const elements = buildCardBodyElements(input);
    expect(elements).toHaveLength(3);
    expect(elements[1]).toEqual({ tag: 'markdown', content: '````text\n' + code.join('\n') + '\n````' });
    expect(elements[0].content).toContain('Run:');
    expect(elements[2].content).toContain('Done.');
  });

  it('keeps multiple code blocks and intervening list-item prose in order', () => {
    const input = [
      '- Start', '  ```js', '  first();', '  ```',
      '', '  Continue', '',
      '  ~~~js', '  second();', '  ~~~', '- Done',
    ].join('\n');
    expect(buildCardBodyElements(input)).toEqual([
      { tag: 'markdown', content: '- Start' },
      { tag: 'markdown', content: '```js\nfirst();\n```' },
      { tag: 'markdown', content: 'Continue' },
      { tag: 'markdown', content: '~~~js\nsecond();\n~~~' },
      { tag: 'markdown', content: '- Done' },
    ]);
  });

  it('lifts indented code in a list without closing on literal backticks', () => {
    const input = ['- Example:', '', '      ```', '      literal', '      ```', '', '- Done'].join('\n');
    expect(buildCardBodyElements(input)[1]).toEqual({
      tag: 'markdown', content: '````\n```\nliteral\n```\n````',
    });
  });

  it('does not turn deeply indented continuation paragraphs into code after a lifted fence', () => {
    const input = [
      '- Outer', '  - Start', '    ```js', '    first();', '    ```',
      '', '    Continue', '', '    Another paragraph', '', '- Done',
    ].join('\n');
    expect(buildCardBodyElements(input)).toEqual([
      { tag: 'markdown', content: '- Outer\n  - Start' },
      { tag: 'markdown', content: '```js\nfirst();\n```' },
      { tag: 'markdown', content: 'Continue\n\nAnother paragraph\n\n- Done' },
    ]);
  });

  it.each([
    ['1.', '   ', '2. next'],
    ['1. 2.', '      ', '2. next'],
    ['1) 3. +', '        ', '2) next'],
    ['- 2.', '     ', '- next'],
    ['1.\t2.', '       ', '2. next'],
  ])('keeps same-line numbering %s before a lifted code fence', (markers, indent, next) => {
    const input = [markers + ' ```js', indent + '  run();', indent + '```', next].join('\n');
    expect(buildCardBodyElements(input)).toEqual([
      { tag: 'markdown', content: markers },
      { tag: 'markdown', content: '```js\n  run();\n```' },
      { tag: 'markdown', content: next },
    ]);
  });

  it('keeps same-line numbering on consecutive nested fences, including an empty one', () => {
    const input = ['1. 2. ~~~js', '      run();', '      ~~~', '   3. ```', '      ```', '2. next'].join('\n');
    expect(buildCardBodyElements(input)).toEqual([
      { tag: 'markdown', content: '1. 2.' },
      { tag: 'markdown', content: '~~~js\nrun();\n~~~' },
      { tag: 'markdown', content: '3.' },
      { tag: 'markdown', content: '```\n```' },
      { tag: 'markdown', content: '2. next' },
    ]);
  });

  it('keeps same-line numbering before indented code without copying a marker from the code', () => {
    expect(buildCardBodyElements('1. 2.     3. literal\n2. next')).toEqual([
      { tag: 'markdown', content: '1. 2.' },
      { tag: 'markdown', content: '```\n3. literal\n```' },
      { tag: 'markdown', content: '2. next' },
    ]);
  });

  it('keeps code-only list items and empty code fences', () => {
    expect(buildCardBodyElements('- ```js\n  run();\n  ```\n- ```\n  ```')).toEqual([
      { tag: 'markdown', content: '```js\nrun();\n```' },
      { tag: 'markdown', content: '```\n```' },
    ]);
  });

  it('keeps other blocks between lifted code and continuation paragraphs', () => {
    const input = '- Start\n  ```js\n  run();\n  ```\n\n  ### Details\n\n  First paragraph\n\n  Second paragraph';
    const elements = buildCardBodyElements(input);
    expect(elements[2].content).toBe('### Details\n\nFirst paragraph\n\nSecond paragraph');
  });

  it('keeps source indentation of multi-paragraph list items when no code is lifted', () => {
    // The startLine > map[0] guard must keep the generic source-slice path
    // for paragraphs before any lifted code: stripping their indentation here
    // would make CommonMark render the later paragraphs outside the list item.
    const input = '- a\n\n  p1\n\n  p2';
    expect(buildCardBodyElements(input)).toEqual([
      { tag: 'markdown', content: '- a\n\n  p1\n\n  p2' },
    ]);
  });

  it('keeps source markers of multi-paragraph quotes when no code is lifted', () => {
    const input = '> q\n>\n> p1\n>\n> p2';
    expect(buildCardBodyElements(input)).toEqual([
      { tag: 'markdown', content: '> q\n>\n> p1\n>\n> p2' },
    ]);
  });

  it('Bug B: 3-backtick nested fences don\'t corrupt later prose', () => {
    // CommonMark treats this as TWO adjacent code blocks (the "outer" closes
    // at the first inner ```). markdown-it parses the same way. The
    // important guarantee is: no stray ``` literals leak into the rendered
    // markdown content, and prose after the blocks survives intact.
    const input = [
      '**给你一个 prompt：**',
      '```plain_text',
      '外层第一行',
      '```',
      'const x = 1',
      '```',
      '外层最后一行',
      '```',
      '',
      '后续散文段落',
    ].join('\n');
    const out = buildCardBodyElements(input);
    const content = mdElements(out).map(e => e.content).join('\n\n');
    // Trailing prose must survive untouched.
    expect(content).toContain('后续散文段落');
    // No stray fence character runs other than balanced ``` pairs.
    const fenceRuns = content.match(/```/g) ?? [];
    expect(fenceRuns.length % 2).toBe(0);
  });

  it('4-backtick outer fence preserves a 3-backtick inner verbatim (CommonMark nesting)', () => {
    const input = [
      '````plain_text',
      'instruction:',
      '```',
      'inner code',
      '```',
      '````',
    ].join('\n');
    const out = buildCardBodyElements(input);
    const content = mdElements(out)[0].content;
    expect(content).toMatch(/^````plain_text/m);
    expect(content).toMatch(/```\ninner code\n```/);
    expect(content).toMatch(/^````$/m);
  });

  describe('blocks nested inside list items', () => {
    const parser = new MarkdownIt({ html: false, linkify: false, breaks: false });
    // An indented code block is the regression signature: a fragment whose
    // first line keeps 4+ spaces is parsed as `code_block` instead of a list.
    const indentedCodeBlocks = (elements: any[]): unknown[] =>
      mdElements(elements).flatMap(element =>
        parser.parse(element.content, {}).filter(token => token.type === 'code_block'));
    const markdownContents = (elements: any[]): string[] =>
      mdElements(elements).map(element => element.content);

    it('lifts consecutive indented quotes from nested list subitems', () => {
      const input = [
        '1. Outer item:',
        '   - Child A:',
        '     > Quote body A.',
        '   - Child B:',
        '     > Quote body B.',
      ].join('\n');
      const out = buildCardBodyElements(input);

      expect(markdownContents(out)).toEqual([
        '1. Outer item:\n   - Child A:',
        '> Quote body A.',
        '- Child B:',
        '> Quote body B.',
      ]);
      // Both quotes survive as standalone, column-0 blockquotes.
      expect(markdownContents(out).filter(content => content.startsWith('> '))).toEqual([
        '> Quote body A.',
        '> Quote body B.',
      ]);
      // The truncated sibling marker must not remain indented into a code block.
      expect(indentedCodeBlocks(out)).toHaveLength(0);
      expect(out.some(element => element.tag === 'markdown' && element.content === '- Child B:')).toBe(true);

      // The same content survives the full canonical card envelope.
      const card = JSON.parse(buildCanonicalFinalReplyCard({ markdown: input }));
      const cardText = JSON.stringify(card.body.elements);
      expect(cardText).toContain('Quote body A.');
      expect(cardText).toContain('Quote body B.');
    });

    it.each([
      ['four-space sublist indentation', [
        '- Outer',
        '    - Deep A',
        '        > Deep quote A.',
        '    - Deep B',
        '        > Deep quote B.',
      ]],
      ['six-space sublist indentation under an ordered item', [
        '1. Outer',
        '      - Deep A',
        '          > Deep quote A.',
        '      - Deep B',
        '          > Deep quote B.',
      ]],
    ])('normalizes %s after lifting a quote', (_label, lines) => {
      const out = buildCardBodyElements(lines.join('\n'));
      const contents = markdownContents(out);

      expect(contents.filter(content => content === '> Deep quote A.')).toHaveLength(1);
      expect(contents.filter(content => content === '> Deep quote B.')).toHaveLength(1);
      expect(indentedCodeBlocks(out)).toHaveLength(0);
      // Every element starts at column 0; leading spaces would make Feishu's
      // CommonMark parser treat the fragment as an indented code block.
      for (const content of contents) {
        expect(content.split('\n')[0]).not.toMatch(/^ {4,}/);
      }
      expect(contents.join('\n')).toContain('Deep A');
      expect(contents.join('\n')).toContain('Deep B');
    });

    it('preserves multi-paragraph quotes with blank quote lines and nested fences', () => {
      const input = [
        '- Item A',
        '  > First paragraph',
        '  >',
        '  > Second paragraph',
        '  > ```js',
        '  > const value = 1;',
        '  > ```',
        '- Item B',
      ].join('\n');
      const out = buildCardBodyElements(input);
      const contents = markdownContents(out);

      expect(contents).toContain('> First paragraph\n>\n> Second paragraph');
      const fence = out.find(element =>
        element.tag === 'markdown' && element.content.includes('```js'));
      expect(fence?.content).toBe('```js\nconst value = 1;\n```');
      expect(contents.join('\n')).toContain('- Item B');
      expect(indentedCodeBlocks(out)).toHaveLength(0);
    });

    it('dedents a sibling marker following an intervening paragraph', () => {
      const input = [
        '- Outer',
        '    - A',
        '        > Quote A.',
        '',
        '        Paragraph after quote A.',
        '',
        '    - B',
        '        > Quote B.',
      ].join('\n');
      const out = buildCardBodyElements(input);
      const contents = markdownContents(out);

      expect(contents).toContain('Paragraph after quote A.\n\n- B');
      expect(contents.filter(content => content === '> Quote A.')).toHaveLength(1);
      expect(contents.filter(content => content === '> Quote B.')).toHaveLength(1);
      expect(indentedCodeBlocks(out)).toHaveLength(0);
    });

    it('trims quote-only separator lines at lifted quote boundaries', () => {
      const input = [
        '- Item A',
        '  >',
        '  > Actual quote.',
        '  >',
        '- Item B',
      ].join('\n');
      const out = buildCardBodyElements(input);
      const contents = markdownContents(out);

      expect(contents.filter(content => content.includes('Actual quote.')))
        .toEqual(['> Actual quote.']);
      expect(contents).not.toContain('>');
      expect(indentedCodeBlocks(out)).toHaveLength(0);
    });

    it('expands tab indentation when dedenting lifted fragments', () => {
      const input = [
        '- Outer',
        '\t- A',
        '\t  > Quote A.',
        '',
        '\t  Paragraph after quote A.',
        '',
        '\t- B',
        '\t  > Quote B.',
      ].join('\n');
      const out = buildCardBodyElements(input);
      const contents = markdownContents(out);

      expect(contents).toContain('Paragraph after quote A.\n\n- B');
      expect(contents.filter(content => content === '> Quote A.')).toHaveLength(1);
      expect(contents.filter(content => content === '> Quote B.')).toHaveLength(1);
      expect(indentedCodeBlocks(out)).toHaveLength(0);
    });

    it.each([
      ['bullet', '- > Quote on the marker line\n- next'],
      ['ordered', '1. > Quote on the marker line\n2. next'],
      ['nested', '- Outer\n  - > Quote on the marker line\n  - next'],
    ])('lifts a quote that shares its list marker (%s)', (_label, input) => {
      const out = buildCardBodyElements(input);
      const contents = markdownContents(out);

      expect(contents.filter(content => content === '> Quote on the marker line'))
        .toHaveLength(1);
      expect(contents.join('\n')).toContain('next');
      expect(indentedCodeBlocks(out)).toHaveLength(0);
    });

    describe('numbered code in a quote (#6910)', () => {
      it.each([
        ['> 1. ```js\n>    x();\n>    ```', ['> 1.', '```js\nx();\n```']],
        ['> > 5) ~~~\n> >    2. literal\n> >    ~~~', ['> > 5)', '~~~\n2. literal\n~~~']],
        ['> 1.     3. literal\n> 2. next', ['> 1.', '```\n3. literal\n```', '> 2. next']],
        ['1. > - 7. ~~~~md\n   >      ```\n   >      ~~~~\n2. next',
          ['1.', '> - 7.', '~~~~md\n```\n~~~~', '2. next']],
      ] as const)('keeps the source marker before the code: %s', (source, expected) => {
        expect(markdownContents(buildCardBodyElements(source))).toEqual(expected);
      });

      it.each(['', '   '])('keeps a lifted fence together with extra indent "%s"', indent => {
        const prefix = '   > ' + indent;
        const source = ['1. > 2. ```js', prefix + 'x();', prefix + '```', '2. next'].join('\n');
        expect(markdownContents(buildCardBodyElements(source))).toEqual([
          '1.', '> 2.', '```js\nx();\n```', '2. next',
        ]);
      });

      it('keeps the paragraph after the matching fence outside the code', () => {
        const source = '12. > 4. ~~~js\n    > x();\n    > ~~~\n    > after\n13. next';
        expect(markdownContents(buildCardBodyElements(source))).toEqual([
          '12.', '> 4.', '~~~js\nx();\n~~~', '> after', '13. next',
        ]);
      });

      it('does not steal a separate, complete code block inside the same quote', () => {
        const source = '> 1. ```js\n> text\n> ```\n> 2. literal\n> ````';
        expect(markdownContents(buildCardBodyElements(source))).toEqual([
          '> 1.', '```js\n```', 'text', '```\n2. literal\n```',
        ]);
      });

      it('does not consume an unrelated fence or infer markers from literal code', () => {
        const source = '> 1. ```js\n\n> ```\n> 2. literal\n> ```';
        expect(markdownContents(buildCardBodyElements(source))).toEqual([
          '> 1.', '```js\n```', '```\n2. literal\n```',
        ]);
      });

      it.each([
        ['bare URL', 'https://example.com/a_b'],
        ['image syntax', '![alt](https://example.com/a.png)'],
        ['strong punctuation', '**label:**value'],
      ])('does not run prose normalization on recovered code: %s', (_label, body) => {
        const fence = ['```js', body, '```'].join('\n');
        expect(markdownContents(buildCardBodyElements([
          '> 1. ```js', `> ${body}`, '> ```',
        ].join('\n')))).toEqual(['> 1.', fence]);
        expect(markdownContents(buildCardBodyElements([
          '1. > 2. ```js', `   > ${body}`, '   > ```',
        ].join('\n')))).toEqual(['1.', '> 2.', fence]);
      });

      it('reparses until every exposed numbered fence is separated', () => {
        const source = [
          '> 1. ```js', '> a();', '> ```',
          '> 2. ~~~js', '> b();', '> ~~~',
        ].join('\n');
        expect(markdownContents(buildCardBodyElements(source))).toEqual([
          '> 1.', '```js\na();\n```',
          '> 2.', '~~~js\nb();\n~~~',
        ]);
      });

      it.each([
        ['top-level quote', [
          '> 1. ```js', '> a();', '> ```',
          '> 2. ```js', '> b();', '> ```',
        ].join('\n'), [
          '> 1.', '```js\na();\n```', '> 2.', '```js\nb();\n```',
        ]],
        ['quote lifted from a list', [
          '1. > 1. ```js', '   > a();', '   > ```',
          '   > 2. ```js', '   > b();', '   > ```',
          '2. next',
        ].join('\n'), [
          '1.', '> 1.', '```js\na();\n```',
          '> 2.', '```js\nb();\n```', '2. next',
        ]],
      ] as const)('separates adjacent same-delimiter numbered blocks in a %s', (_label, source, expected) => {
        expect(markdownContents(buildCardBodyElements(source))).toEqual(expected);
      });

      it.each(['```', '~~~'])('keeps a hidden middle item starting with %s', middle => {
        const source = ['```', middle, '```'].map((run, i) =>
          '> ' + (i + 1) + '. ' + run + 'js\n> call(' + (i + 1) + ');\n> ' + run,
        ).join('\n');
        expect(markdownContents(buildCardBodyElements(source))).toEqual([
          '> 1.', '```js\ncall(1);\n```', '> 2.', middle + 'js\ncall(2);\n' + middle, '> 3.', '```js\ncall(3);\n```',
        ]);
      });

      it('recovers a pair of backtick blocks hidden between tilde fences', () => {
        const items = ['~~~', '```', '```', '~~~', '```'].map((run, i) => [
          '> ' + (i + 1) + (i % 2 ? ')' : '.'),
          run + 'js\n> call(' + i + ');\n> ' + run,
        ]);
        const input = items.map(([n, code]) => n + ' ' + code).join('\n');
        expect(prepareCardMarkdown(input)).toBe(items.map(([n, code]) => n + '\n> ' + code).join('\n'));
      });

      it('preserves the quote indent and is stable when a prepared card is rendered again', () => {
        const prepared = prepareCardMarkdown('  > 2. ```js\n  > run();\n  > ```');
        expect(prepared).toBe('  > 2.\n  > ```js\n  > run();\n  > ```');
        expect(prepareCardMarkdown(prepared)).toBe(prepared);
      });

      it.each([
        ['- - -', '\\- \\- \\-'],
        ['* * *', '\\* \\* \\*'],
      ])('escapes a thematic-break run in the preserved prefix: %s', (run, escaped) => {
        const source = ['> 1. ' + run + ' ```js', '> x();', '> ```'].join('\n');
        expect(markdownContents(buildCardBodyElements(source))).toEqual([
          '> 1. ' + escaped, '```js\nx();\n```',
        ]);
      });

      it('escapes the thematic-break run through a lifted outer list', () => {
        const source = ['1. > 2. - - - ```js', '   > x();', '   > ```', '2. next'].join('\n');
        expect(markdownContents(buildCardBodyElements(source))).toEqual([
          '1.', '> 2. \\- \\- \\-', '```js\nx();\n```', '2. next',
        ]);
      });

      it('leaves a correctly indented second block intact', () => {
        const source = '> 1. ```js\n> a();\n> ```\n> 2. ```js\n>    b();\n>    ```';
        expect(markdownContents(buildCardBodyElements(source))).toEqual([
          '> 1.', '```js\na();\n```', '> 2.', '```js\nb();\n```',
        ]);
      });

      it('never sends code examples to the reply image resolver', async () => {
        const seen: string[] = [];
        const markdown = await resolveCardMarkdownImages(
          '> 1. ```md\n> ![code](code.png)\n> ```\n\n![photo](photo.png)',
          async source => { seen.push(source); return 'img_v3_02k_photo'; },
        );
        expect(seen).toEqual(['photo.png']);
        expect(markdown).toContain('![code](code.png)');
      });

      it('dedents quote continuation lines by the outer marker width', () => {
        const source = '12. > first line\n    > second line\n13. next';
        expect(markdownContents(buildCardBodyElements(source))).toEqual([
          '12.', '> first line\n> second line', '13. next',
        ]);
      });

      it.each([
        ['info string', '> 1. ```js\n> x();\n> ```py',
          ['> 1.', '```js\n```', 'x();', '```py\n```']],
        ['different delimiter run', '> 1. ````js\n> x();\n> ```',
          ['> 1.', '````js\n````', 'x();', '```\n```']],
        ['different delimiter character', '> 1. ```js\n> x();\n> ~~~',
          ['> 1.', '```js\n```', 'x();', '~~~\n~~~']],
      ])('does not merge across a %s fence', (_label, source, expected) => {
        expect(markdownContents(buildCardBodyElements(source))).toEqual(expected);
      });

      it('does not merge a nested quote line into the malformed fence', () => {
        const source = '> 1. ```js\n> > quoted\n> ```';
        expect(markdownContents(buildCardBodyElements(source))).toEqual([
          '> 1.', '```js\n```', '> > quoted', '```\n```',
        ]);
      });
    });

    it('preserves ordered markers for quote-only list items', () => {
      const input = '1. > Quote A\n\n2. > Quote B';
      const out = buildCardBodyElements(input);

      expect(markdownContents(out)).toEqual([
        '1.',
        '> Quote A',
        '2.',
        '> Quote B',
      ]);
      expect(indentedCodeBlocks(out)).toHaveLength(0);
    });

    it.each([
      ['1. 2.', '2. next'],
      ['1) 3. +', '2) next'],
      ['1.\t2.', '2. next'],
    ])('preserves compact nested list markers before a lifted quote (%s)', (markers, next) => {
      const out = buildCardBodyElements(`${markers} > quote\n\n${next}`);
      expect(markdownContents(out)).toEqual([markers, '> quote', next]);
    });

    it('preserves compact nested list markers before a lifted table', () => {
      const out = buildCardBodyElements([
        '1. 2. | A |',
        '      | - |',
        '      | x |',
        '2. next',
      ].join('\n'));
      expect(out).toMatchObject([
        { tag: 'markdown', content: '1. 2.' },
        { tag: 'table', rows: [{ c0: 'x' }] },
        { tag: 'markdown', content: '2. next' },
      ]);
    });

    it.each([
      ['-', '1. A'],
      ['1.', '2. A'],
    ])('does not copy marker-like table headers after %s into the list prefix', (marker, header) => {
      const out = buildCardBodyElements([
        `${marker} ${header} | B`,
        '    --- | ---',
        '    x | y',
      ].join('\n'));
      expect(out).toMatchObject([
        { tag: 'markdown', content: marker },
        { tag: 'table', columns: [{ display_name: header }, { display_name: 'B' }], rows: [{ c0: 'x', c1: 'y' }] },
      ]);
    });

    it.each(['- - -', '* * *', '- - - -'])('keeps lifted markers %s from becoming a thematic break', markers => {
      const indent = ' '.repeat(markers.length + 1);
      for (const block of ['> quote', `| A |\n${indent}| - |\n${indent}| x |`]) {
        const out = buildCardBodyElements(`${markers} ${block}`);
        const prefix = markdownContents(out)[0]!;
        const tokens = parser.parse(prefix, {});
        expect(tokens.some(token => token.type === 'hr')).toBe(false);
        expect(tokens.find(token => token.type === 'inline')?.children?.map(token => token.content).join('')).toBe(markers);
        expect(out[1]).toMatchObject(block.startsWith('>')
          ? { tag: 'markdown', content: '> quote' }
          : { tag: 'table', rows: [{ c0: 'x' }] });
      }
    });

    it('keeps a nested list when a tab crosses the dedent boundary', () => {
      const input = '- Outer\n  > Quote\n  - B\n\t  - C';
      const out = buildCardBodyElements(input);
      const suffix = markdownContents(out)
        .find(content => content.includes('- B') && content.includes('- C'));

      expect(suffix).toBe('- B\n    - C');
      expect(parser.parse(suffix!, {}).some(token => token.type === 'bullet_list_open'))
        .toBe(true);
      expect(indentedCodeBlocks(out)).toHaveLength(0);
    });

    it('preserves ordered markers for tables sharing the marker line', () => {
      const input = [
        '1. | A |',
        '   | - |',
        '   | x |',
        '2. | B |',
        '   | - |',
        '   | y |',
      ].join('\n');
      const out = buildCardBodyElements(input);

      expect(out.map(element => element.tag))
        .toEqual(['markdown', 'table', 'markdown', 'table']);
      expect(markdownContents(out)).toEqual(['1.', '2.']);
      expect(out.filter(element => element.tag === 'table')
        .map(element => element.rows)).toEqual([[{ c0: 'x' }], [{ c0: 'y' }]]);
    });

    it('lifts a native table nested inside a list item', () => {
      const input = [
        '- Item A',
        '  | H1 | H2 |',
        '  | --- | --- |',
        '  | a | b |',
        '- Item B',
      ].join('\n');
      const out = buildCardBodyElements(input);
      const tables = out.filter(element => element.tag === 'table');

      expect(tables).toHaveLength(1);
      expect(tables[0]!.columns.map((column: any) => column.display_name)).toEqual(['H1', 'H2']);
      expect(tables[0]!.rows).toEqual([{ c0: 'a', c1: 'b' }]);
      const contents = markdownContents(out).join('\n');
      expect(contents).toContain('- Item A');
      expect(contents).toContain('- Item B');
      expect(indentedCodeBlocks(out)).toHaveLength(0);
    });

    it('splits a table nested inside a quote lifted from a list', () => {
      const input = [
        '- Item A',
        '  > | H1 | H2 |',
        '  > | --- | --- |',
        '  > | a | b |',
        '  - Item B',
      ].join('\n');
      const out = buildCardBodyElements(input);
      const tables = out.filter(element => element.tag === 'table');

      expect(tables).toHaveLength(1);
      expect(tables[0]!.rows).toEqual([{ c0: 'a', c1: 'b' }]);
      expect(markdownContents(out).join('\n')).toContain('- Item B');
      expect(indentedCodeBlocks(out)).toHaveLength(0);
    });

    it('counts nested tables toward the native table cap without losing rows', () => {
      const table = (index: number) => [
        `- item ${index}`,
        `  | A${index} | B${index} |`,
        '  | --- | --- |',
        `  | x${index} | y${index} |`,
      ].join('\n');
      const markdown = Array.from({ length: 6 }, (_, index) => table(index)).join('\n');
      const card = JSON.parse(buildCanonicalFinalReplyCard({ markdown }));
      const elements = card.body.elements as any[];

      expect(elements.filter(element => element.tag === 'table')).toHaveLength(5);
      const overflow = elements.find(element =>
        element.tag === 'div' && typeof element.text?.content === 'string'
        && element.text.content.includes('A5'));
      expect(overflow?.text.content).toContain('y5');
    });

    it('leaves an ordinary top-level blockquote unchanged', () => {
      const input = ['> First line', '>', '> Second line'].join('\n');
      expect(buildCardBodyElements(input)).toEqual([
        { tag: 'markdown', content: input },
      ]);
    });

    it('keeps lifting fences from top-level quotes as before', () => {
      const input = [
        '> before',
        '> ```js',
        '> x();',
        '> ```',
      ].join('\n');
      expect(markdownContents(buildCardBodyElements(input))).toEqual([
        '> before',
        '```js\nx();\n```',
      ]);
    });
  });

  it('GFM pipe table → native `table` element (not text)', () => {
    const input = [
      '| Col A | Col B |',
      '| --- | --- |',
      '| a1 | b1 |',
      '| a2 | b2 |',
    ].join('\n');
    const out = buildCardBodyElements(input);
    const tables = out.filter(e => e.tag === 'table');
    expect(tables).toHaveLength(1);
    expect(tables[0].columns).toHaveLength(2);
    expect(tables[0].columns[0].display_name).toBe('Col A');
    expect(tables[0].rows).toEqual([
      { c0: 'a1', c1: 'b1' },
      { c0: 'a2', c1: 'b2' },
    ]);
  });

  it('keeps five native tables per card and preserves overflow in place across image rows', () => {
    const table = (n: number) => `| Item | Count |\n| --- | --- |\n| item-${n} | 0 |\n| last-${n} | 2 |`;
    const first = [1, 2, 3, 4, 5].map(table).join('\n\n');
    const markdown = [first, '![](img_v2_a) ![](img_v2_b)', table(6), 'between', table(7), 'end'].join('\n\n');
    const elements = JSON.parse(buildCanonicalFinalReplyCard({ markdown })).body.elements;
    const tables = elements.filter((e: any) => e.tag === 'table');
    expect(tables).toHaveLength(5);
    expect(tables[4].rows[0].c0).toBe('item-5');
    expect(elements[5].tag).toBe('column_set');
    expect(elements[6].text).toEqual({ tag: 'plain_text', content: 'Item | Count\nitem-6 | 0\nlast-6 | 2' });
    expect(elements[7].content).toContain('between');
    expect(elements[8].text.content).toContain('last-7 | 2');
    expect(elements[9].content).toContain('end');
    expect(buildCardBodyElements(first).filter(e => e.tag === 'table')).toHaveLength(5);
  });

  it('native table auto-sizes wrapped rows instead of single-line ellipsis clipping', () => {
    // Regression: row_height was hardcoded to 'low', pinning every row to one
    // line so any cell whose text wrapped was truncated with an ellipsis.
    const longCell = 'one '.repeat(40).trim();
    const input = [
      '| A rather long header that itself needs to wrap | B |',
      '| --- | --- |',
      `| ${longCell} | b1 |`,
    ].join('\n');
    const out = buildCardBodyElements(input);
    const table = out.find(e => e.tag === 'table');
    expect(table).toBeTruthy();
    expect(table.row_height).toBe('auto');
    // Feishu caps auto rows at 32px–999px; without an explicit cap the
    // component default is only 124px, which still clips dense cells.
    expect(table.row_max_height).toBe('300px');
    expect(table.header_style.lines).toBeGreaterThanOrEqual(2);
    // The full cell content survives into the row data; wrapping is the
    // renderer's job, not a reason to clip at build time.
    expect(table.rows[0].c0).toBe(longCell);
  });

  it('table flanked by prose → prose, table, prose are separate elements', () => {
    const input = [
      'before',
      '',
      '| a | b |',
      '| - | - |',
      '| 1 | 2 |',
      '',
      'after',
    ].join('\n');
    const out = buildCardBodyElements(input);
    expect(out.map(e => e.tag)).toEqual(['markdown', 'table', 'markdown']);
    expect(out[0].content).toBe('before');
    expect(out[2].content).toBe('after');
  });

  it('bullet list survives as one markdown block', () => {
    const input = ['- one', '- two', '- three'].join('\n');
    const out = buildCardBodyElements(input);
    expect(mdElements(out)[0].content).toContain('- one');
    expect(mdElements(out)[0].content).toContain('- three');
  });

  it('preserves the original backtick run when re-emitting fences', () => {
    const input = '`````\nfive backticks\n`````';
    const out = buildCardBodyElements(input);
    expect(mdElements(out)[0].content).toMatch(/^`````/);
  });

  it('defensive unescape: line-start escaped fences (\\` × 3) are recovered', () => {
    // Production bug: an LLM bot wrote `\`\`\`` inside `<<'EOF'` so the
    // markdown reaching us has literal backslash-backticks. CommonMark says
    // each `\\\`` is just a literal backtick, so no fence opens. Our
    // pre-processor strips the backslashes on whole-line escaped fences and
    // recovers the code block.
    const input = ['prose:', '\\`\\`\\`', 'const x = 1', '\\`\\`\\`', 'after'].join('\n');
    const out = buildCardBodyElements(input);
    const content = mdElements(out)[0].content;
    expect(content).toMatch(/```\nconst x = 1\n```/);
    expect(content).not.toContain('\\`');
  });

  it('defensive unescape: opening with language tag works', () => {
    const input = ['\\`\\`\\`bash', 'echo hi', '\\`\\`\\`'].join('\n');
    const out = buildCardBodyElements(input);
    expect(mdElements(out)[0].content).toMatch(/```bash\necho hi\n```/);
  });

  it('defensive unescape: mixed (escaped open + real close) still recovers', () => {
    const input = ['\\`\\`\\`ts', 'const a = 2', '```'].join('\n');
    const out = buildCardBodyElements(input);
    expect(mdElements(out)[0].content).toMatch(/```ts\nconst a = 2\n```/);
  });

  it('defensive unescape: indented fence (≤3 spaces) is normalized', () => {
    const input = ['  \\`\\`\\`', 'code', '  \\`\\`\\`'].join('\n');
    const out = buildCardBodyElements(input);
    expect(mdElements(out)[0].content).toMatch(/```\s*\ncode\s*\n```/);
  });

  it('defensive unescape: inline \\` is left alone', () => {
    // Inline backslash-backtick is a legitimate CommonMark escape — we must
    // not touch it. Only whole-line pure escape sequences trigger.
    const input = 'use \\`raw\\` to escape backticks inline';
    const out = buildCardBodyElements(input);
    // Source still contains the inline escape; markdown-it renders it as a
    // literal backtick which is fine.
    expect(mdElements(out)[0].content).toContain('\\`raw\\`');
  });

  it('defensive unescape: line with text mixed in is left alone', () => {
    // "Use \\`\\`\\` for fences" is prose mentioning escape syntax — the line
    // is not pure escaped backticks, so we don't touch it.
    const input = 'Use \\`\\`\\` for fences';
    const out = buildCardBodyElements(input);
    expect(mdElements(out)[0].content).toContain('\\`\\`\\`');
  });
});

describe('normalizeLocalHomeLinks', () => {
  const home = '/Users/alice';
  const absoluteHomeFileExists = (path: string) => path.startsWith('/Users/alice/');

  it('restores the leading slash dropped from a current-home link', () => {
    expect(normalizeLocalHomeLinks('[report](Users/alice/work/report.md)', home, '/tmp/project', absoluteHomeFileExists))
      .toBe('[report](/Users/alice/work/report.md)');
    expect(normalizeLocalHomeLinks('[report](users/alice/work/report.md)', home, '/tmp/project', absoluteHomeFileExists))
      .toBe('[report](/Users/alice/work/report.md)');
  });

  it('supports an angle-bracket destination containing spaces', () => {
    expect(normalizeLocalHomeLinks('[report](<Users/alice/My Project/report.md>)', home, '/tmp/project', absoluteHomeFileExists))
      .toBe('[report](</Users/alice/My Project/report.md>)');
  });

  it('repairs a destination with a CommonMark-escaped slash', () => {
    expect(normalizeLocalHomeLinks(
      '[report](Users/alice\\/work/report.md)', home, '/tmp/project',
      path => path === '/Users/alice/work/report.md',
    )).toBe('[report](/Users/alice\\/work/report.md)');
  });

  it('does not alter absolute, web, or unrelated relative links', () => {
    const input = [
      '[absolute](/Users/alice/work/a.md)',
      '[web](https://example.test/Users/alice/a.md)',
      '[relative](Users/guide.md)',
      '[other user](Users/bob/a.md)',
    ].join('\n');
    expect(normalizeLocalHomeLinks(input, home)).toBe(input);
  });

  it('preserves a current-home-shaped target when it exists relative to cwd', () => {
    const seen: string[] = [];
    const input = '[report](Users/alice/work/report.md)';
    const output = normalizeLocalHomeLinks(input, home, '/tmp/project', path => {
      seen.push(path);
      return path === '/tmp/project/Users/alice/work/report.md';
    });

    expect(output).toBe(input);
    expect(seen).toEqual(['/tmp/project/Users/alice/work/report.md']);
  });

  it('uses the source case when checking a cwd-relative target on Linux', () => {
    const input = '[case-relative](Home/alice/a.md)';
    const seen: string[] = [];
    const output = normalizeLocalHomeLinks(input, '/home/alice', '/tmp/project', path => {
      seen.push(path);
      return path === '/tmp/project/Home/alice/a.md' || path === '/home/alice/a.md';
    });

    expect(output).toBe(input);
    expect(seen).toEqual(['/tmp/project/Home/alice/a.md']);
  });

  it('preserves an exact-case relative file using real filesystem checks', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-md-card-case-'));
    const fakeHome = join(root, 'home', 'alice');
    const cwd = join(root, 'project');
    const canonicalRelative = fakeHome.replace(/^\/+/, '');
    const sourceRelative = canonicalRelative.replace(/home\/alice$/, 'Home/alice');
    try {
      mkdirSync(join(fakeHome), { recursive: true });
      mkdirSync(join(cwd, sourceRelative), { recursive: true });
      writeFileSync(join(fakeHome, 'a.md'), 'absolute');
      writeFileSync(join(cwd, sourceRelative, 'a.md'), 'relative');
      const input = `[case-relative](${sourceRelative}/a.md)`;
      expect(normalizeLocalHomeLinks(input, fakeHome, cwd)).toBe(input);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('repairs a current-home-shaped target when it does not exist relative to cwd', () => {
    expect(normalizeLocalHomeLinks(
      '[report](Users/alice/work/report.md)',
      home,
      '/tmp/project',
      path => path === '/Users/alice/work/report.md',
    )).toBe('[report](/Users/alice/work/report.md)');
  });

  it('repairs Codex :line and :line:column file destinations', () => {
    const exists = (path: string) => path === '/Users/alice/work/file.ts';
    expect(normalizeLocalHomeLinks(
      '[line](Users/alice/work/file.ts:57)', home, '/tmp/project', exists,
    )).toBe('[line](/Users/alice/work/file.ts:57)');
    expect(normalizeLocalHomeLinks(
      '[column](Users/alice/work/file.ts:57:9)', home, '/tmp/project', exists,
    )).toBe('[column](/Users/alice/work/file.ts:57:9)');
  });

  it('prefers a real filename containing a numeric colon suffix', () => {
    const seen: string[] = [];
    const exists = (path: string) => {
      seen.push(path);
      return path === '/Users/alice/work/file.ts:57';
    };
    expect(normalizeLocalHomeLinks(
      '[file](Users/alice/work/file.ts:57)', home, '/tmp/project', exists,
    )).toBe('[file](/Users/alice/work/file.ts:57)');
    expect(seen).toContain('/Users/alice/work/file.ts:57');
    expect(seen).not.toContain('/Users/alice/work/file.ts');
  });

  it('does not guess when neither the relative nor absolute target exists', () => {
    const input = '[report](Users/alice/work/missing.md)';
    expect(normalizeLocalHomeLinks(input, home, '/tmp/project', () => false)).toBe(input);
  });

  it('does not allow a home-shaped target to escape the home via dot segments', () => {
    const input = '[passwd](Users/alice/../../../etc/passwd)';
    const seen: string[] = [];
    expect(normalizeLocalHomeLinks(input, home, '/tmp/project', path => {
      seen.push(path);
      return path === '/etc/passwd';
    })).toBe(input);
    expect(seen).toEqual([]);
  });

  it('does not let a source-position fallback escape the home', () => {
    const input = '[escape](Users/alice/..:123)';
    const seen: string[] = [];
    expect(normalizeLocalHomeLinks(input, home, '/tmp/project', path => {
      seen.push(path);
      return path === '/Users/alice/..';
    })).toBe(input);
    expect(seen).toEqual([
      '/tmp/project/Users/alice/..:123',
      '/Users/alice/..:123',
    ]);
  });

  it('uses lexical repair without filesystem probes when requested', () => {
    const seen: string[] = [];
    expect(normalizeLocalHomeLinks(
      '[report](Users/alice/work/report.md)',
      home,
      '/tmp/project',
      path => { seen.push(path); return true; },
      'lexical',
    )).toBe('[report](/Users/alice/work/report.md)');
    expect(seen).toEqual([]);

    expect(normalizeLocalHomeLinks(
      '[escape](Users/alice/..:123)', home, '/tmp/project', () => true, 'lexical',
    )).toBe('[escape](Users/alice/..:123)');
  });

  it('leaves prepared content untouched without filesystem probes when disabled', () => {
    const input = '[report](Users/alice/work/report.md)';
    expect(normalizeLocalHomeLinks(
      input,
      home,
      '/tmp/project',
      () => { throw new Error('filesystem probe must stay disabled'); },
      'disabled',
    )).toBe(input);
  });

  it('never rewrites explicit dot-relative targets', () => {
    const input = [
      '[same dir](./Users/alice/report.md)',
      '[parent dir](../Users/alice/report.md)',
    ].join('\n');
    expect(normalizeLocalHomeLinks(input, home, '/tmp/project', () => false)).toBe(input);
  });

  it('does not rewrite examples inside inline or fenced code', () => {
    const input = [
      '`[inline](Users/alice/a.md)`',
      '```markdown',
      '[fenced](Users/alice/b.md)',
      '```',
      '[real](Users/alice/c.md)',
    ].join('\n');
    expect(normalizeLocalHomeLinks(input, home, '/tmp/project', absoluteHomeFileExists)).toBe([
      '`[inline](Users/alice/a.md)`',
      '```markdown',
      '[fenced](Users/alice/b.md)',
      '```',
      '[real](/Users/alice/c.md)',
    ].join('\n'));
  });

  it('does not rewrite a link-shaped example in an indented code block', () => {
    const input = [
      '    [indented](Users/alice/a.md)',
      '',
      '[real](Users/alice/a.md)',
    ].join('\n');
    expect(normalizeLocalHomeLinks(input, home, '/tmp/project', absoluteHomeFileExists)).toBe([
      '    [indented](Users/alice/a.md)',
      '',
      '[real](/Users/alice/a.md)',
    ].join('\n'));
  });

  it('does not rewrite a link-shaped example in a multiline code span', () => {
    const input = [
      '`first line',
      '[code](Users/alice/a.md)',
      'last line`',
      '',
      '[real](Users/alice/a.md)',
    ].join('\n');
    expect(normalizeLocalHomeLinks(input, home, '/tmp/project', absoluteHomeFileExists)).toBe([
      '`first line',
      '[code](Users/alice/a.md)',
      'last line`',
      '',
      '[real](/Users/alice/a.md)',
    ].join('\n'));
  });

  it('does not rewrite malformed link syntax that markdown-it rejects', () => {
    const input = '[not closed](Users/alice/a.md';
    expect(normalizeLocalHomeLinks(input, home, '/tmp/project', absoluteHomeFileExists)).toBe(input);
  });

  it('does not treat vertical-tab or form-feed as valid link whitespace', () => {
    const input = [
      '[vertical](\vUsers/alice/a.md)',
      '[form](\fUsers/alice/a.md)',
      '[real](Users/alice/a.md)',
    ].join('\n');
    expect(normalizeLocalHomeLinks(input, home, '/tmp/project', absoluteHomeFileExists)).toBe([
      '[vertical](\vUsers/alice/a.md)',
      '[form](\fUsers/alice/a.md)',
      '[real](/Users/alice/a.md)',
    ].join('\n'));
  });

  it('does not rewrite escaped link syntax or image destinations', () => {
    const input = [
      '\\[escaped](Users/alice/a.md)',
      '![image](Users/alice/a.md)',
      '[real](Users/alice/a.md)',
    ].join('\n');
    expect(normalizeLocalHomeLinks(input, home, '/tmp/project', absoluteHomeFileExists)).toBe([
      '\\[escaped](Users/alice/a.md)',
      '![image](Users/alice/a.md)',
      '[real](/Users/alice/a.md)',
    ].join('\n'));
  });

  it('does not rewrite code inside nested blockquote and list fences', () => {
    const input = [
      '> ```markdown',
      '> [quoted](Users/alice/a.md)',
      '> ```',
      '',
      '- item',
      '  ```markdown',
      '  [listed](Users/alice/a.md)',
      '  ```',
      '',
      '[real](Users/alice/a.md)',
    ].join('\n');
    expect(normalizeLocalHomeLinks(input, home, '/tmp/project', absoluteHomeFileExists)).toBe([
      '> ```markdown',
      '> [quoted](Users/alice/a.md)',
      '> ```',
      '',
      '- item',
      '  ```markdown',
      '  [listed](Users/alice/a.md)',
      '  ```',
      '',
      '[real](/Users/alice/a.md)',
    ].join('\n'));
  });

  it('preserves CRLF, angle brackets, query, fragment, and link title bytes', () => {
    const input = '[report](  <Users/alice/My Project/a.md?raw=1#L2>  "title"  )\r\nnext';
    expect(normalizeLocalHomeLinks(input, home, '/tmp/project', absoluteHomeFileExists))
      .toBe('[report](  </Users/alice/My Project/a.md?raw=1#L2>  "title"  )\r\nnext');
  });

  it('uses markdown semantics with lone-CR line endings', () => {
    const input = [
      'intro',
      '',
      '~~~',
      '[fenced](Users/alice/a.md)',
      '~~~',
      '',
      '    [indented](Users/alice/a.md)',
      '',
      '[real](Users/alice/a.md)',
    ].join('\r');
    expect(normalizeLocalHomeLinks(input, home, '/tmp/project', absoluteHomeFileExists)).toBe([
      'intro',
      '',
      '~~~',
      '[fenced](Users/alice/a.md)',
      '~~~',
      '',
      '    [indented](Users/alice/a.md)',
      '',
      '[real](/Users/alice/a.md)',
    ].join('\r'));
  });

  it('repairs a multiline link destination inside a blockquote', () => {
    const input = '> [report](\n> Users/alice/a.md)';
    expect(normalizeLocalHomeLinks(input, home, '/tmp/project', absoluteHomeFileExists))
      .toBe('> [report](\n> /Users/alice/a.md)');
  });

  it('repairs real links inside GFM table cells', () => {
    const input = [
      '| file | note |',
      '| --- | --- |',
      '| [report](Users/alice/a.md) | keep |',
    ].join('\n');
    expect(normalizeLocalHomeLinks(input, home, '/tmp/project', absoluteHomeFileExists)).toBe([
      '| file | note |',
      '| --- | --- |',
      '| [report](/Users/alice/a.md) | keep |',
    ].join('\n'));
  });

  it('keeps exact offsets for a table link after an escaped pipe', () => {
    const input = [
      '| file |',
      '| --- |',
      '| before \\| [report](Users/alice/a.md) |',
    ].join('\n');
    expect(normalizeLocalHomeLinks(input, home, '/tmp/project', absoluteHomeFileExists)).toBe([
      '| file |',
      '| --- |',
      '| before \\| [report](/Users/alice/a.md) |',
    ].join('\n'));
  });

  it('does not combine link syntax across table cell boundaries', () => {
    const input = [
      '| first | second |',
      '| --- | --- |',
      '| [label | ](Users/alice/a.md) |',
    ].join('\n');
    expect(normalizeLocalHomeLinks(input, home, '/tmp/project', absoluteHomeFileExists)).toBe(input);
  });

  it('does not let an unmatched backtick in one table cell hide a real link in the next', () => {
    const input = [
      '| first | second |',
      '| --- | --- |',
      '| `code | [report](Users/alice/a.md) |',
    ].join('\n');
    expect(normalizeLocalHomeLinks(input, home, '/tmp/project', absoluteHomeFileExists)).toBe([
      '| first | second |',
      '| --- | --- |',
      '| `code | [report](/Users/alice/a.md) |',
    ].join('\n'));
  });

  it('repairs a link in a leading-pipe table nested in a blockquote', () => {
    const input = [
      '> | first | second |',
      '> | --- | --- |',
      '> | keep | [report](Users/alice/a.md) |',
    ].join('\n');
    expect(normalizeLocalHomeLinks(input, home, '/tmp/project', absoluteHomeFileExists)).toBe([
      '> | first | second |',
      '> | --- | --- |',
      '> | keep | [report](/Users/alice/a.md) |',
    ].join('\n'));
  });

  it('repairs repeated links in separate table cells independently', () => {
    const input = [
      '| first | second |',
      '| --- | --- |',
      '| [one](Users/alice/a.md) | [two](Users/alice/a.md) |',
    ].join('\n');
    expect(normalizeLocalHomeLinks(input, home, '/tmp/project', absoluteHomeFileExists)).toBe([
      '| first | second |',
      '| --- | --- |',
      '| [one](/Users/alice/a.md) | [two](/Users/alice/a.md) |',
    ].join('\n'));
  });

  it('repairs a destination that repeats the home prefix later in its path', () => {
    const input = '[nested](Users/alice/archive/Users/alice/a.md)';
    expect(normalizeLocalHomeLinks(input, home, '/tmp/project', path => (
      path === '/Users/alice/archive/Users/alice/a.md'
    ))).toBe('[nested](/Users/alice/archive/Users/alice/a.md)');
  });

  it('repairs a link reference destination but not an image-only reference', () => {
    const input = [
      '[report][file]',
      '![preview][image]',
      '',
      '[file]: Users/alice/a.md',
      '[image]: Users/alice/image.png',
    ].join('\n');
    expect(normalizeLocalHomeLinks(input, home, '/tmp/project', absoluteHomeFileExists)).toBe([
      '[report][file]',
      '![preview][image]',
      '',
      '[file]: /Users/alice/a.md',
      '[image]: Users/alice/image.png',
    ].join('\n'));
  });

  it('does not let an unmatched backtick suppress later link repair', () => {
    const input = 'unmatched ` example\n[real](Users/alice/c.md)';
    expect(normalizeLocalHomeLinks(input, home, '/tmp/project', absoluteHomeFileExists))
      .toBe('unmatched ` example\n[real](/Users/alice/c.md)');
  });

  it('supports a Linux home directory', () => {
    expect(normalizeLocalHomeLinks(
      '[log](home/alice/run.log)',
      '/home/alice',
      '/tmp/project',
      path => path === '/home/alice/run.log',
    ))
      .toBe('[log](/home/alice/run.log)');
  });

  it('is applied by the card rendering pipeline', () => {
    const home = homedir().replace(/\/+$/, '');
    const missingSlash = home.replace(/^\/+/, '');
    const content = mdElements(buildCardBodyElements(`[report](${missingSlash})`))[0].content;
    expect(content).toBe(`[report](${home})`);
  });

  it('restores escaped fences before the card pipeline normalizes links', () => {
    const home = homedir().replace(/\/+$/, '');
    const relativeHome = home.replace(/^\/+/, '');
    const input = [
      '\\`\\`\\`markdown',
      `[code](${relativeHome})`,
      '\\`\\`\\`',
      '',
      `[real](${relativeHome})`,
    ].join('\n');
    const content = mdElements(buildCardBodyElements(input, tmpdir()))[0].content;
    expect(content).toContain(`[code](${relativeHome})`);
    expect(content).toContain(`[real](${home})`);
  });

  it('uses the caller working directory when the card pipeline disambiguates a relative target', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'botmux-md-card-cwd-'));
    const relativeHome = homedir().replace(/^\/+|\/+$/g, '');
    mkdirSync(join(cwd, relativeHome), { recursive: true });
    try {
      const input = `[home](${relativeHome})`;
      const content = mdElements(buildCardBodyElements(input, cwd))[0].content;
      expect(content).toBe(input);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('buildMarkdownCard', () => {
  it('uses wide-screen chrome consistently across ordinary reply builders', () => {
    const cards = [
      buildMarkdownCard('hello'),
      buildCanonicalFinalReplyCard({ markdown: 'hello' }),
      buildContextualReplyCard({
        title: 'Local turn',
        assistantText: 'hello',
        assistantLabel: 'Codex',
      }),
    ].map(json => JSON.parse(json));

    for (const card of cards) {
      expect(card.config).toEqual({ update_multi: true, width_mode: 'fill' });
    }
  });

  it('keeps explicit builder and fallback-final body layout identical', () => {
    const markdown = '# 结果\n\n已完成。\n\n## 验证\n\n- build\n- test';
    const explicitSendElements = buildImageCardElements(markdown, []);
    const fallbackElements = JSON.parse(buildCanonicalFinalReplyCard({
      markdown,
      brand: '',
    })).body.elements;

    expect(fallbackElements).toEqual(explicitSendElements);
  });

  it('omits raw Codex citations from the Feishu reply body', () => {
    const firstCitation = '\uE200cite\uE202turn1view0\uE202turn0search1\uE201';
    const secondCitation = '\uE200cite\uE202turn1view1\uE201';
    const firstParagraph = '查看 [说明](https://example.com/docs)。';
    const secondParagraph = '检查 `manifest.xml`。';
    const markdown = `${firstParagraph}${firstCitation}\n\n${secondParagraph}${secondCitation}`;
    const card = JSON.parse(buildCanonicalFinalReplyCard({ markdown, brand: '' }));

    expect(mdElements(card.body.elements).map(element => element.content)).toEqual([
      `${firstParagraph}\n\n${secondParagraph}`,
    ]);
  });

  it('renders native context in the reply-card footer (token stays off the footer)', () => {
    const json = buildMarkdownCard('hello', 'ou_abc', undefined, 'zh', undefined, 'filesystem', {
      context: { usedTokens: 159_861, windowTokens: 258_400, percentUsed: 62 },
      tokens: { in: 3_739_570, out: 23_299 },
    });
    const card = JSON.parse(json);
    const footer = card.body.elements.at(-1).content;

    expect(footer).toContain('上下文 159.9K/258.4K (62%)');
    // Footer variant is context-only (design: keep the cramped footer clean);
    // the cumulative token line lives on the streaming card, not here.
    expect(footer).not.toContain('Token');
    expect(footer).not.toContain('↑3.7M');
    expect(footer).toContain('<at id=ou_abc></at>');
  });

  it('omits malformed native usage instead of rendering NaN or Infinity', () => {
    const json = buildMarkdownCard('hello', undefined, '', 'zh', undefined, 'filesystem', {
      context: { usedTokens: Number.NaN, windowTokens: 258_400 },
      tokens: { in: Number.POSITIVE_INFINITY, out: 23_299 },
    });
    const card = JSON.parse(json);
    const rendered = JSON.stringify(card);

    expect(card.body.elements.map((element: any) => element.tag)).not.toContain('hr');
    expect(rendered).not.toContain('上下文');
    expect(rendered).not.toContain('Token');
    expect(rendered).not.toContain('NaN');
    expect(rendered).not.toContain('Infinity');
  });

  it('does not invent a percentage when the native snapshot has no percentage', () => {
    const json = buildMarkdownCard('hello', undefined, '', 'zh', undefined, 'filesystem', {
      context: { usedTokens: 12_345, windowTokens: 100_000 },
      tokens: null,
    });
    const footer = JSON.parse(json).body.elements.at(-1).content;

    expect(footer).toContain('上下文 12.3K/100K');
    expect(footer).not.toContain('(12%)');
    expect(footer).not.toContain('Token');
  });

  it('reply-card footer omits token entirely when context is absent (context-only footer)', () => {
    const json = buildMarkdownCard('hello', undefined, '', 'zh', undefined, 'filesystem', {
      context: null,
      tokens: { in: 67_890, out: 123 },
    });
    const card = JSON.parse(json);
    const rendered = JSON.stringify(card);
    // Footer is context-only; with no context there is nothing to show, so the
    // token line does NOT leak into the footer (it lives on the streaming card).
    expect(rendered).not.toContain('Token');
    expect(rendered).not.toContain('上下文');
    expect(card.body.elements.map((element: any) => element.tag)).not.toContain('hr');
  });

  it('streaming variant renders 本轮 + 累计 token (context missing)', () => {
    const seg = cardUsageFooterSegment(
      { context: null, tokens: { in: 67_890, out: 123 }, turnTokens: { in: 5_000, out: 1_200 } },
      'zh',
      'streaming',
    );
    expect(seg).toContain('本轮 ↑5K ↓1.2K');
    expect(seg).toContain('累计 ↑67.9K ↓123');
    expect(seg).not.toContain('上下文');
  });

  it('streaming variant appends the session cache hit rate after 累计', () => {
    // Claude: in = input + cache_read + cache_create (cache-inclusive).
    const usage = { context: null, tokens: { in: 1_000_000, out: 7_800, cacheReadTokens: 873_000, cacheCreateTokens: 120_000 } };
    expect(cardUsageFooterSegment(usage, 'zh', 'streaming')).toBe('累计 ↑1M ↓7.8K · 缓存命中 87%');
    expect(cardUsageFooterSegment(usage, 'en', 'streaming')).toBe('Total ↑1M ↓7.8K · Cache hit 87%');
    // Footer variant stays context-only.
    expect(cardUsageFooterSegment(usage, 'zh', 'footer')).toBeNull();
  });

  it('cache hit rate floors, shows 0% for write-only caches and hides without cache activity', () => {
    const seg = (tokens: NonNullable<CardUsageSnapshot['tokens']>) =>
      cardUsageFooterSegment({ context: null, tokens }, 'zh', 'streaming');
    // Floor, so a nearly-full cache never reads as 100%.
    expect(seg({ in: 1000, out: 10, cacheReadTokens: 996, cacheCreateTokens: 4 })).toBe('累计 ↑1K ↓10 · 缓存命中 99%');
    expect(seg({ in: 1000, out: 10, cacheReadTokens: 1000 })).toBe('累计 ↑1K ↓10 · 缓存命中 100%');
    // Cache written but never read is an honest 0%.
    expect(seg({ in: 50_000, out: 100, cacheReadTokens: 0, cacheCreateTokens: 40_000 })).toBe('累计 ↑50K ↓100 · 缓存命中 0%');
    // Codex reports cached reads only (no cache_creation field).
    expect(seg({ in: 200_000, out: 900, cacheReadTokens: 150_000 })).toBe('累计 ↑200K ↓900 · 缓存命中 75%');
    // A dialect with no cache fields folds to 0/0 — unknown, not 0%.
    expect(seg({ in: 50_000, out: 100, cacheReadTokens: 0, cacheCreateTokens: 0 })).toBe('累计 ↑50K ↓100');
    expect(seg({ in: 50_000, out: 100 })).toBe('累计 ↑50K ↓100');
    // A remote provider reporting cacheCreate alone (no read field) still shows
    // an honest 0% rather than hiding cache activity.
    expect(seg({ in: 50_000, out: 100, cacheCreateTokens: 40_000 })).toBe('累计 ↑50K ↓100 · 缓存命中 0%');
  });

  it('cache hit rate keeps exact integer percentages under floating point', () => {
    const seg = (tokens: NonNullable<CardUsageSnapshot['tokens']>) =>
      cardUsageFooterSegment({ context: null, tokens }, 'zh', 'streaming');
    // (read / in) * 100 lands on x.99999… for these exact integer ratios;
    // multiplying first must keep them at 29% / 57% / 58%.
    expect(seg({ in: 1_000_000, out: 100, cacheReadTokens: 290_000 })).toBe('累计 ↑1M ↓100 · 缓存命中 29%');
    expect(seg({ in: 1_000_000, out: 100, cacheReadTokens: 570_000 })).toBe('累计 ↑1M ↓100 · 缓存命中 57%');
    expect(seg({ in: 1_000_000, out: 100, cacheReadTokens: 580_000 })).toBe('累计 ↑1M ↓100 · 缓存命中 58%');
  });

  it('keeps the metric formatter runtime-free so the streaming renderer owns the tail', () => {
    const seg = cardUsageFooterSegment(
      {
        context: { usedTokens: 80_700, windowTokens: 258_400, percentUsed: 31 },
        tokens: { in: 1_400_000, out: 7_800 },
        model: 'GPT-5.6-Sol',
        reasoningEffort: 'xhigh',
      },
      'zh',
      'streaming',
    );
    expect(seg).toBe('上下文 80.7K/258.4K (31%) · 累计 ↑1.4M ↓7.8K');
    expect(seg).not.toContain('GPT-5.6-Sol');
  });

  it('cardUsageRuntimeSegment renders a compact model (bold) + effort tail', () => {
    expect(cardUsageRuntimeSegment(
      { context: null, tokens: null, model: 'GPT-5.6-Sol', reasoningEffort: 'xhigh' },
    )).toBe('**GPT-5.6-Sol** xhigh');
    // no effort -> model only, no trailing space/placeholder
    expect(cardUsageRuntimeSegment(
      { context: null, tokens: null, model: 'gpt-4o' },
    )).toBe('**gpt-4o**');
    // no model -> nothing
    expect(cardUsageRuntimeSegment(
      { context: null, tokens: null, reasoningEffort: 'xhigh' },
    )).toBeNull();
  });

  it('preserves Cursor effort and fast variants encoded in the selected model ID', () => {
    for (const model of ['claude-opus-5-5-high', 'claude-opus-5-5-high-fast']) {
      expect(cardUsageRuntimeSegment({ context: null, tokens: null, model })).toBe(`**${model}**`);
    }
  });

  it('includes known model/effort in a signed final footer without token metrics', () => {
    const card = JSON.parse(buildCanonicalFinalReplyCard({
      markdown: 'Answer', brand: '',
      usage: { context: null, tokens: null, model: 'gpt-5.6-sol', reasoningEffort: 'high' },
    }));
    const footer = card.body.elements.find((e: any) => e.element_id === 'botmux_reply_footer');
    expect(footer.content).toContain('**gpt-5.6-sol** high');
    expect(footer.content).toContain(REPLY_CARD_FOOTER_MARKER);
    expect(footer.content).not.toMatch(/Context|上下文|↑|↓/);
  });

  it('renders a backend variant between the model and reasoning effort', () => {
    expect(cardUsageRuntimeSegment(
      { context: null, tokens: null, model: 'GPT-5.6-Terra', modelBackendVariant: 'max', reasoningEffort: 'xhigh' },
    )).toBe('**GPT-5.6-Terra** Max · xhigh');
  });

  it('strips a leading provider/ routing prefix from the model name', () => {
    // model_hub/es1_orange_o48 → es1_orange_o48 (relay namespace hidden);
    // underscores are markdown-escaped by the shared compact formatter.
    expect(cardUsageRuntimeSegment(
      { context: null, tokens: null, model: 'model_hub/es1_orange_o48' },
    )).toBe('**es1\\_orange\\_o48**');
    // a value with no slash is untouched
    expect(cardUsageRuntimeSegment(
      { context: null, tokens: null, model: 'gpt-5.6-sol' },
    )).toBe('**gpt-5.6-sol**');
    // only a clean single-token prefix + one slash is removed
    expect(cardUsageRuntimeSegment(
      { context: null, tokens: null, model: 'a/b/c' },
    )).toBe('**b/c**');
  });

  it('keeps the metric formatter empty when only runtime identity is known', () => {
    expect(cardUsageFooterSegment(
      {
        context: null,
        tokens: null,
        model: 'GPT-5.6-Sol',
        reasoningEffort: 'xhigh',
      },
      'zh',
      'streaming',
    )).toBeNull();
  });

  it('escapes runtime labels and truncates long model names', () => {
    const seg = cardUsageRuntimeSegment(
      {
        context: { usedTokens: 1 },
        tokens: null,
        model: `[very-long-${'x'.repeat(60)}] <at id=ou_fake></at>`,
        reasoningEffort: '*xhigh*',
      },
    )!;
    expect(seg).toContain('**\\[very-long-');
    expect(seg).toContain('**… \\*xhigh\\*');
    expect(seg).not.toContain('<at id=ou_fake>');
    expect(seg.length).toBeLessThan(100);
  });

  it('omits an all-zero token line (new session / synthetic zero-usage record)', () => {
    // A brand-new topic's first read can catch a transcript record whose usage
    // object has zero/absent token fields → in=out=0. Rendering "↑0 ↓0" is
    // meaningless noise, so the token segment must be omitted (streaming variant,
    // where token would otherwise show).
    const seg = cardUsageFooterSegment(
      { context: null, tokens: { in: 0, out: 0 }, turnTokens: { in: 0, out: 0 } },
      'zh',
      'streaming',
    );
    expect(seg).toBeNull();
  });

  it('streaming variant still renders when only one direction is zero (real one-sided usage)', () => {
    const seg = cardUsageFooterSegment(
      { context: null, tokens: { in: 12_345, out: 0 }, turnTokens: null },
      'zh',
      'streaming',
    );
    expect(seg).toContain('累计 ↑12.3K ↓0');
  });

  it('promotes rounded compact values at unit boundaries (streaming token)', () => {
    const seg = cardUsageFooterSegment(
      {
        context: { usedTokens: 999_950, windowTokens: 999_950_000 },
        tokens: { in: 999_950_000, out: 999_950 },
        turnTokens: null,
      },
      'en',
      'streaming',
    );
    expect(seg).toContain('Context 1M/1B');
    expect(seg).toContain('Total ↑1B ↓1M');
    expect(seg).not.toMatch(/1000[KM]/);
  });

  it('omits the usage footer when the Agent CLI reports neither metric', () => {
    const json = buildMarkdownCard('hello', undefined, '', 'zh', undefined, 'filesystem', {
      context: null,
      tokens: null,
    });
    const card = JSON.parse(json);
    const rendered = JSON.stringify(card);

    expect(card.body.elements.map((element: any) => element.tag)).not.toContain('hr');
    expect(rendered).not.toContain('上下文');
    expect(rendered).not.toContain('Token');
    expect(rendered).not.toContain('不可用');
  });

  it('keeps brand and recipient chrome when usage is entirely missing', () => {
    const json = buildMarkdownCard('hello', 'ou_abc', undefined, 'zh', undefined, 'filesystem', {
      context: null,
      tokens: null,
    });
    const footer = JSON.parse(json).body.elements.at(-1).content;

    expect(footer).toContain('[botmux](');
    expect(footer).toContain('<at id=ou_abc></at>');
    expect(footer).not.toContain('上下文');
    expect(footer).not.toContain('Token');
    expect(footer).not.toContain('不可用');
  });

  it('appends footer hr + grey link element', () => {
    const json = buildMarkdownCard('hello');
    const card = JSON.parse(json);
    const tags = card.body.elements.map((e: any) => e.tag);
    expect(tags).toContain('hr');
    const last = card.body.elements[card.body.elements.length - 1];
    expect(last.content).toContain('[botmux](');
  });

  it('addresses recipient in footer when openId is provided', () => {
    const json = buildMarkdownCard('hi', 'ou_abc');
    const card = JSON.parse(json);
    const last = card.body.elements[card.body.elements.length - 1];
    expect(last.content).toContain('<at id=ou_abc></at>');
  });

  it('omits recipient line when openId is undefined', () => {
    const json = buildMarkdownCard('hi');
    const card = JSON.parse(json);
    const last = card.body.elements[card.body.elements.length - 1];
    expect(last.content).not.toContain('<at id=');
  });
});

describe('buildReplyCardFooter', () => {
  it('keeps timing-only footers identifiable and omits invalid timing', () => {
    const footer = buildReplyCardFooter({ brand: '', executionDurationMs: 0, locale: 'en' });
    expect(footer?.content).toContain('Execution time 0.0s');
    expect(footer?.element.element_id).toBe('botmux_reply_footer');
    expect(buildReplyCardFooter({ brand: '', executionDurationMs: -1 })).toBeNull();
    expect(buildReplyCardFooter({ brand: '', executionDurationMs: Number.NaN })).toBeNull();
    expect(buildReplyCardFooter({ brand: '', executionDurationMs: Number.POSITIVE_INFINITY })).toBeNull();
  });

  it('centralizes brand, usage, and ordered recipients for every reply-card path', () => {
    const footer = buildReplyCardFooter({
      brand: 'Acme',
      usage: {
        context: { usedTokens: 12_345 },
        tokens: { in: 67_890, out: 123 },
      },
      recipientOpenIds: ['ou_owner', 'ou_reviewer'],
      locale: 'zh',
    });

    expect(footer?.content).toContain(
      `Acme ·${REPLY_CARD_FOOTER_MARKER} `
      + '上下文 12.3K · '
      + '发送给：<at id=ou_owner></at> <at id=ou_reviewer></at>',
    );
    expect(footer?.content).not.toContain('github.com/deepcoldy/bot%6Dux');
    // Footer is context-only — the cumulative token line does not appear here.
    expect(footer?.content).not.toContain('Token');
    expect(footer?.content).not.toContain('\u200B');
    expect(footer?.element).toMatchObject({
      tag: 'markdown',
      element_id: 'botmux_reply_footer',
      text_size: 'notation',
      content: footer?.content,
    });
  });

  it('appends the canonical signed footer to caller-supplied v2 cards', () => {
    const original = {
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', content: 'body' }] },
    };
    const card = appendReplyCardFooterToV2Card(original, {
      brand: '',
      recipientOpenIds: ['ou_owner', 'ou_owner'],
      locale: 'en',
    }) as any;

    expect(card).not.toBe(original);
    expect(original.body.elements).toHaveLength(1);
    expect(card.body.elements.at(-1)).toMatchObject({
      tag: 'markdown',
      element_id: 'botmux_reply_footer',
    });
    expect(card.body.elements.at(-1).content).toContain('Sent to: <at id=ou_owner></at>');
    expect(card.body.elements.at(-1).content).not.toContain('github.com/deepcoldy/bot%6Dux');
  });

  it('rejects caller-supplied cards without schema-2 body elements', () => {
    expect(appendReplyCardFooterToV2Card(
      { elements: [] },
      { brand: '', recipientOpenIds: ['ou_owner'] },
    )).toBeNull();
    expect(appendReplyCardFooterToV2Card(
      { schema: '1.0', body: { elements: [] } },
      { brand: '', recipientOpenIds: ['ou_owner'] },
    )).toBeNull();
  });

  it('rejects a custom card that already occupies the canonical footer id', () => {
    expect(appendReplyCardFooterToV2Card(
      {
        schema: '2.0',
        body: {
          elements: [{
            tag: 'column_set',
            columns: [{
              tag: 'column',
              elements: [{ tag: 'markdown', element_id: 'botmux_reply_footer', content: 'x' }],
            }],
          }],
        },
      },
      { brand: '', recipientOpenIds: ['ou_owner'] },
    )).toBeNull();
  });

  it('rejects footer-id collisions in localized header tag components', () => {
    expect(appendReplyCardFooterToV2Card(
      {
        schema: '2.0',
        header: {
          i18n_text_tag_list: {
            zh_cn: [{
              tag: 'text_tag',
              element_id: 'botmux_reply_footer',
              text: { tag: 'plain_text', content: '状态' },
            }],
          },
        },
        body: { elements: [{ tag: 'markdown', content: 'body' }] },
      },
      { brand: '', recipientOpenIds: ['ou_owner'] },
    )).toBeNull();
  });

  it('does not treat callback payload fields as card element-id collisions', () => {
    const card = appendReplyCardFooterToV2Card(
      {
        schema: '2.0',
        body: {
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: '提交' },
            behaviors: [{
              type: 'callback',
              value: { tag: 'deploy', element_id: 'botmux_reply_footer' },
            }],
          }],
        },
      },
      { brand: '', recipientOpenIds: ['ou_owner'] },
    ) as any;

    expect(card).not.toBeNull();
    expect(card.body.elements.at(-1).element_id).toBe('botmux_reply_footer');
  });

  it('does NOT sign a default-brand-only footer (no usage, no recipient) — avoids a dangling "botmux ·"', () => {
    const footer = buildReplyCardFooter({});
    expect(footer?.content).toContain(DEFAULT_BRAND_LABEL);
    // Brand alone is legitimate content with no `@` → no ownership marker, so it
    // renders "botmux" without a trailing separator dot.
    expect(footer?.content).not.toContain(
      '[·](https://github.com/deepcoldy/bot%6Dux#reply-card-footer-v1)',
    );
  });

  it('signs a usage-only footer with non-link text', () => {
    const footer = buildReplyCardFooter({
      brand: '', // brand off
      usage: { context: { usedTokens: 5_000, windowTokens: 200_000, percentUsed: 2.5 }, tokens: null, turnTokens: null },
    });
    expect(footer?.content).toContain('⁣');
    expect(footer?.content).not.toContain('github.com/deepcoldy/bot%6Dux');
  });

  it('does not render a separator or link when brand is disabled and only recipient remains', () => {
    const footer = buildReplyCardFooter({
      brand: '',
      recipientOpenIds: ['ou_abc'],
    });
    expect(footer?.content).toContain('⁣');
    expect(footer?.content).not.toContain('github.com/deepcoldy/bot%6Dux');
    expect(footer?.content).not.toContain('·');
    expect(footer?.content).toContain('<at id=ou_abc></at>');
    expect(footer?.content.replaceAll(REPLY_CARD_FOOTER_MARKER, '')).toBe(
      "<font color='grey'>发送给：<at id=ou_abc></at></font>",
    );
  });

  it('signs a default-brand + usage footer with a plain separator', () => {
    const footer = buildReplyCardFooter({
      usage: { context: { usedTokens: 5_000, windowTokens: 200_000, percentUsed: 2.5 }, tokens: null, turnTokens: null },
    });
    expect(footer?.content).toContain(DEFAULT_BRAND_LABEL);
    expect(footer?.content).toContain(
      `${DEFAULT_BRAND_LABEL} ·${REPLY_CARD_FOOTER_MARKER} 上下文 5K/200K (3%)`,
    );
    expect(footer?.content).not.toContain('github.com/deepcoldy/bot%6Dux');
  });
});

// ─── Footer brand label (per-bot configurable) ────────────────────────────

describe('brandFooterSegment', () => {
  it('undefined (unset) → default botmux brand', () => {
    expect(brandFooterSegment(undefined)).toBe(DEFAULT_BRAND_LABEL);
  });
  it('empty / whitespace → null (brand off)', () => {
    expect(brandFooterSegment('')).toBeNull();
    expect(brandFooterSegment('   ')).toBeNull();
  });
  it('custom string → verbatim (markdown allowed)', () => {
    expect(brandFooterSegment('[Acme](https://acme.test)')).toBe('[Acme](https://acme.test)');
  });
  it('normalizes custom brands to the footer single-line invariant', () => {
    expect(brandFooterSegment(' Acme\n  Team\r\nBot ')).toBe('Acme Team Bot');
  });
});

describe('buildMarkdownCard footer brand', () => {
  const lastEl = (json: string) => { const els = JSON.parse(json).body.elements; return els[els.length - 1]; };

  it('unset brand → default botmux footer', () => {
    expect(lastEl(buildMarkdownCard('hi', 'ou_x')).content).toContain(DEFAULT_BRAND_LABEL);
  });

  it('custom brand → custom footer, no botmux', () => {
    const c = lastEl(buildMarkdownCard('hi', 'ou_x', '[Acme](https://acme.test)')).content;
    expect(c).toContain('[Acme](https://acme.test)');
    expect(c).toContain('发送给');
    expect(c).not.toContain('botmux');
  });

  it('empty brand + recipient → footer keeps 发送给 only, no brand', () => {
    const c = lastEl(buildMarkdownCard('hi', 'ou_x', '')).content;
    expect(c).toContain('发送给');
    expect(c).not.toContain('botmux');
  });

  it('empty brand + no recipient → no footer at all (no orphan hr)', () => {
    const els = JSON.parse(buildMarkdownCard('hi', undefined, '')).body.elements;
    expect(els.some((e: any) => e.tag === 'hr')).toBe(false);
    expect(els.some((e: any) => e.element_id === 'botmux_reply_footer')).toBe(false);
    expect(JSON.stringify(els)).not.toContain('botmux');
    expect(els.some((e: any) => e.tag === 'markdown' && /hi/.test(e.content))).toBe(true);
  });
});

describe('buildCardBodyElements image rows', () => {
  it('a line of 2+ raw images → one side-by-side column_set row', () => {
    const out = buildCardBodyElements('**Menu**\n\n![](img_v2_k1) ![](img_v2_k2)\n\n![](img_v2_k3)');
    const rows = out.filter(e => e.tag === 'column_set');
    expect(rows).toHaveLength(1);
    expect(rows[0].columns.map((c: any) => c.elements[0].img_key)).toEqual(['img_v2_k1', 'img_v2_k2']);
    expect(rows[0].columns[0].elements[0].mode).toBe('fit_horizontal');
    // a lone trailing image stays inline markdown, not a row
    const md = mdElements(out).map(e => e.content).join('\n');
    expect(md).toContain('![](img_v2_k3)');
  });

  it('a line with a single image is NOT turned into a row', () => {
    const out = buildCardBodyElements('![](img_v2_only)');
    expect(out.some(e => e.tag === 'column_set')).toBe(false);
  });

  it('image-looking lines inside code fences are left intact (no row)', () => {
    const out = buildCardBodyElements('```\n![](img_v2_a) ![](img_v2_b)\n```');
    expect(out.some(e => e.tag === 'column_set')).toBe(false);
    expect(mdElements(out).map(e => e.content).join('\n')).toContain('![](img_v2_a) ![](img_v2_b)');
  });

  it('a row of non-img_key srcs (model URL/text images) is NOT promoted', () => {
    // A model reply emitting `![](https://…) ![](…)` must not become a native
    // img row — a URL "img_key" makes Feishu reject the whole card. Stays md.
    const url = '![](https://x.test/a.png) ![](https://x.test/b.png)';
    const out = buildCardBodyElements(url);
    expect(out.some(e => e.tag === 'column_set')).toBe(false);
    expect(mdElements(out).map(e => e.content).join('\n')).toContain('https://x.test/a.png');
  });

  it('a row mixing one img_key and one URL is NOT promoted (all-or-nothing)', () => {
    const out = buildCardBodyElements('![](img_v2_real) ![](https://x.test/b.png)');
    expect(out.some(e => e.tag === 'column_set')).toBe(false);
  });

  it('near-miss srcs (img_v2foo.png / img_v2:x) are NOT treated as img_keys', () => {
    // Full-key match required: a bare versioned prefix without the `_<id>` part
    // (or with stray punctuation) is not a real key → no native row.
    expect(buildCardBodyElements('![](img_v2foo.png) ![](img_v3bar.png)')
      .some(e => e.tag === 'column_set')).toBe(false);
    expect(buildCardBodyElements('![](img_v2:x) ![](img_v3:y)')
      .some(e => e.tag === 'column_set')).toBe(false);
  });

  it('image line inside a 4-backtick block with an inner 3-backtick fence stays code', () => {
    // The inner ``` must NOT close the outer ```` block; the image line after
    // it is still code, so it must not be promoted to a native row.
    const input = '````\n```\n![](img_v2_a) ![](img_v2_b)\n```\n````';
    const out = buildCardBodyElements(input);
    expect(out.some(e => e.tag === 'column_set')).toBe(false);
    expect(mdElements(out).map(e => e.content).join('\n')).toContain('![](img_v2_a) ![](img_v2_b)');
  });

  it('a 4-space indented image line (indented code block) is NOT promoted', () => {
    const out = buildCardBodyElements('text\n\n    ![](img_v2_a) ![](img_v2_b)');
    expect(out.some(e => e.tag === 'column_set')).toBe(false);
  });

  it('an image row wrapped in a multi-line code span is NOT promoted to a native row', () => {
    // markdown-it reads both `![](...)` as literal characters inside one code
    // span. Promoting them to a native img row hands Feishu a key-shaped src as
    // an img_key it cannot resolve, and then the whole card is rejected
    // (230099/200570) — which costs the card even its real, valid images.
    for (const input of [
      '`markdown\n![](img_v3_02k_fake) ![](img_v3_02k_fake)\n`',
      '``markdown\n![](img_v3_02k_fake) ![](img_v3_02k_fake)\n``',
    ]) {
      const out = buildCardBodyElements(input);
      expect(out.some(e => e.tag === 'column_set')).toBe(false);
      expect(out.some(e => e.tag === 'img')).toBe(false);
      expect(mdElements(out).map(e => e.content).join('\n'))
        .toContain('![](img_v3_02k_fake) ![](img_v3_02k_fake)');
    }
  });

  it('a single image wrapped in a multi-line code span is not promoted to a native img', () => {
    const input = '`markdown\n![](img_v3_02k_fake)\n`';
    const out = buildCardBodyElements(input, undefined, undefined, 'small');
    expect(out.some(e => e.tag === 'img')).toBe(false);
    expect(mdElements(out).map(e => e.content).join('\n')).toContain('![](img_v3_02k_fake)');
  });

  it('rows after a code span that closes before them are still promoted', () => {
    // Guards against over-suppression: only lines the parser really sees as
    // code lose their row; the next real image line keeps its side-by-side row.
    const out = buildCardBodyElements('`code\nspan`\n![](img_v2_k1) ![](img_v2_k2)');
    const rows = out.filter(e => e.tag === 'column_set');
    expect(rows).toHaveLength(1);
    expect(rows[0].columns.map((c: any) => c.elements[0].img_key)).toEqual(['img_v2_k1', 'img_v2_k2']);
  });

  it('an unclosed backtick run is literal text, so the image row is still promoted', () => {
    // CommonMark: no matching closing run → not a code span, the images are real.
    const out = buildCardBodyElements('`not a code span\n![](img_v2_k1) ![](img_v2_k2)');
    const rows = out.filter(e => e.tag === 'column_set');
    expect(rows).toHaveLength(1);
    expect(rows[0].columns.map((c: any) => c.elements[0].img_key)).toEqual(['img_v2_k1', 'img_v2_k2']);
  });
});

describe('buildImageCardElements', () => {
  const K = ['img_v2_a', 'img_v2_b', 'img_v2_c', 'img_v2_d'];

  it.each([
    ['medium', 2], ['small', 3], ['tiny', 4],
  ])('fits the whole image in a proportional column: %s', (mode, columnCount) => {
    for (const [markdown, keys] of [['截图', [K[0]]], ['![截图](img:0)', [K[0]]], ['![截图](img_v2_a)', []]] as const) {
      const out = buildImageCardElements(markdown, [...keys], undefined, undefined, mode as string);
      const row = out.find(e => e.tag === 'column_set');
      expect(row).toMatchObject({ flex_mode: 'none', horizontal_spacing: '0px' });
      expect(row.columns).toHaveLength(columnCount as number);
      for (const column of row.columns) expect(column).toMatchObject({ width: 'weighted', weight: 1 });
      for (const column of row.columns.slice(1)) expect(column.elements).toEqual([]);
      const img = row.columns[0].elements[0];
      expect(img).toMatchObject({ tag: 'img', img_key: K[0], scale_type: 'fit_horizontal', preview: true });
      expect(img).not.toHaveProperty('mode');
      expect(img).not.toHaveProperty('size');
      expect(img).not.toHaveProperty('custom_width');
    }
  });

  it('keeps the default output identical, including explicit fit_horizontal', () => {
    const legacy = buildCardBodyElements('截图\n\n![](img_v2_a)');
    expect(buildImageCardElements('截图', [K[0]])).toEqual(legacy);
    expect(buildImageCardElements('截图', [K[0]], undefined, undefined, 'fit_horizontal')).toEqual(legacy);
  });

  it('sizes standalone placeholders and trailing images without resizing a grid', () => {
    const out = buildImageCardElements('![预览](img:0)\n\n![](img:1,2)', K, undefined, undefined, 'tiny');
    const rows = out.filter(e => e.tag === 'column_set');
    expect(rows[0].columns[0].elements[0]).toMatchObject({ img_key: K[0], scale_type: 'fit_horizontal', alt: { content: '预览' } });
    expect(rows[2].columns[0].elements[0]).toMatchObject({ img_key: K[3], scale_type: 'fit_horizontal' });
    expect(rows[1]).toEqual(buildImageCardElements('![](img:0,1)', [K[1], K[2]])[0]);
  });

  it('keeps fenced code, indented code, inline prose and remote images as Markdown', () => {
    for (const markdown of ['```\n![](img_v2_a)\n```', '    ![](img_v2_a)', 'see ![](img_v2_a) here', '![](https://example.com/a.png)']) {
      expect(buildCardBodyElements(markdown, undefined, undefined, 'small')).toEqual(buildCardBodyElements(markdown));
    }
  });


  it('no images → identical to buildCardBodyElements', () => {
    expect(buildImageCardElements('hello **world**', [])).toEqual(
      buildCardBodyElements('hello **world**'),
    );
  });

  it('no placeholders → images appended full-width (stacked) at the end', () => {
    const out = buildImageCardElements('intro text', K.slice(0, 2));
    const md = mdElements(out).map(e => e.content).join('\n');
    expect(md).toContain('intro text');
    expect(md).toContain('![](img_v2_a)');
    expect(md).toContain('![](img_v2_b)');
    // appended on separate lines → stacked, not a side-by-side row
    expect(out.some(e => e.tag === 'column_set')).toBe(false);
  });

  it('single-index placeholder → inline full-width image, no trailing dup', () => {
    const out = buildImageCardElements('see ![](img:0) done', [K[0]]);
    const md = mdElements(out).map(e => e.content).join('\n');
    expect(md).toContain('![](img_v2_a)');
    expect(out.some(e => e.tag === 'column_set')).toBe(false);
  });

  it('grouped placeholder of 2 → one column_set row of 2 side-by-side imgs', () => {
    const out = buildImageCardElements('![](img:0,1)', K.slice(0, 2));
    const row = out.find(e => e.tag === 'column_set');
    expect(row).toBeTruthy();
    expect(row.columns).toHaveLength(2);
    expect(row.columns.map((c: any) => c.elements[0].img_key)).toEqual(['img_v2_a', 'img_v2_b']);
    expect(row.columns.every((c: any) => c.width === 'weighted')).toBe(true);
  });

  it('grouped placeholder of 3 → one row of 3', () => {
    const out = buildImageCardElements('![](img:0,1,2)', K.slice(0, 3));
    const row = out.find(e => e.tag === 'column_set');
    expect(row.columns).toHaveLength(3);
  });

  it('two grouped placeholders → two separate rows', () => {
    const out = buildImageCardElements('![](img:0,1)\n\n![](img:2,3)', K);
    const rows = out.filter(e => e.tag === 'column_set');
    expect(rows).toHaveLength(2);
    expect(rows[0].columns.map((c: any) => c.elements[0].img_key)).toEqual(['img_v2_a', 'img_v2_b']);
    expect(rows[1].columns.map((c: any) => c.elements[0].img_key)).toEqual(['img_v2_c', 'img_v2_d']);
  });

  it('text around a group splits into markdown before/after the row', () => {
    const out = buildImageCardElements('top\n\n![](img:0,1)\n\nbottom', K.slice(0, 2));
    expect(out[0]).toMatchObject({ tag: 'markdown', content: 'top' });
    expect(out[1].tag).toBe('column_set');
    expect(out[2]).toMatchObject({ tag: 'markdown', content: 'bottom' });
  });

  it('shares the six-heading promotion budget across image-row segments', () => {
    const input = Array.from({ length: 8 }, (_, index) => [
      `# Section ${index + 1}`,
      `body ${index + 1}`,
      index < 7 ? '![](img:0,1)' : '',
    ].filter(Boolean).join('\n\n')).join('\n\n');
    const out = buildImageCardElements(input, K.slice(0, 2));
    const promoted = out.filter(element => element.text_size === 'heading-2');
    const rendered = mdElements(out).map(element => element.content).join('\n\n');

    expect(out.filter(element => element.tag === 'column_set')).toHaveLength(7);
    expect(promoted).toHaveLength(6);
    expect(rendered).toContain('**Section 7**');
    expect(rendered).toContain('**Section 8**');
  });

  it('mixed: grouped row + an unreferenced image appended at the end', () => {
    const out = buildImageCardElements('![](img:0,1)', K.slice(0, 3));
    expect(out.some(e => e.tag === 'column_set')).toBe(true);
    const md = mdElements(out).map(e => e.content).join('\n');
    expect(md).toContain('![](img_v2_c)'); // index 2 never referenced → trailing
    expect(md).not.toContain('img_v2_a');  // a,b live in the row, not markdown
  });

  it('out-of-range indices in a group are dropped; sole valid one → single img', () => {
    const out = buildImageCardElements('![](img:0,9)', [K[0]]);
    // index 9 invalid → group collapses to a single full-width inline image.
    expect(out.some(e => e.tag === 'column_set')).toBe(false);
    expect(mdElements(out).map(e => e.content).join('\n')).toContain('![](img_v2_a)');
  });

  it('group with all indices out of range → readable omitted-image notice', () => {
    const out = buildImageCardElements('![](img:7,8)', [K[0]]);
    expect(out.some(e => e.tag === 'column_set')).toBe(false);
    const md = mdElements(out).map(e => e.content).join('');
    expect(md).toContain('[Image omitted] [](img:7,8)');
  });
});

describe('buildContextualReplyCard footer brand', () => {
  it('renders the same native usage footer as a regular reply card', () => {
    const els = JSON.parse(buildContextualReplyCard({
      title: 'T',
      assistantText: 'a',
      assistantLabel: 'Codex',
      recipientOpenId: 'ou_x',
      usage: {
        context: { usedTokens: 159_861, windowTokens: 258_400, percentUsed: 62 },
        tokens: { in: 3_739_570, out: 23_299 },
      },
    })).body.elements;
    const footer = els.at(-1).content;

    expect(footer).toContain('上下文 159.9K/258.4K (62%)');
    // Reply-card footer (contextual card too) is context-only; token off-footer.
    expect(footer).not.toContain('Token');
    expect(footer).toContain('<at id=ou_x></at>');
  });

  it('custom brand renders; default botmux omitted', () => {
    const els = JSON.parse(buildContextualReplyCard({
      title: 'T', assistantText: 'a', assistantLabel: 'Claude', recipientOpenId: 'ou_x', brand: 'Acme',
    })).body.elements;
    const last = els[els.length - 1];
    expect(last.text_size).toBe('notation');
    expect(last.content).toContain('Acme');
    expect(last.content).not.toContain('botmux');
  });

  it('empty brand + no recipient → no grey footer element', () => {
    const els = JSON.parse(buildContextualReplyCard({
      title: 'T', assistantText: 'a', assistantLabel: 'Claude', brand: '',
    })).body.elements;
    expect(els.some((e: any) => e.element_id === 'botmux_reply_footer')).toBe(false);
    expect(JSON.stringify(els)).not.toContain('botmux');
  });
});

describe('cardUsageFooterSegment — Claude Code statusline quota (ctx / 5h / 7d)', () => {
  it('footer renders the plain-percentage form `ctx 23% · 5h 18% · 7d 5%` (no bars, no absolutes, no resets_at)', () => {
    const seg = cardUsageFooterSegment(
      {
        context: null,
        tokens: null,
        quota: { contextPercent: 23, fiveHourPercent: 18, fiveHourResetsAtMs: 1_788_000_000_000, sevenDayPercent: 5, sevenDayResetsAtMs: 1_788_086_400_000 },
      },
      'zh',
    );
    expect(seg).toBe('ctx 23% · 5h 18% · 7d 5%');
    // en 同值（纯文本标签两语言一致）
    expect(cardUsageFooterSegment(
      { context: null, tokens: null, quota: { contextPercent: 23, fiveHourPercent: 18, sevenDayPercent: 5 } },
      'en',
    )).toBe('ctx 23% · 5h 18% · 7d 5%');
  });

  it('quota overrides the transcript absolute form even when context tokens are present', () => {
    // Claude Code 的 transcript 有 usedTokens 但没有窗口；statusline 有百分比 → 只渲染 ctx N%。
    const seg = cardUsageFooterSegment(
      { context: { usedTokens: 159_861 }, tokens: { in: 1, out: 2 }, quota: { contextPercent: 23, fiveHourPercent: 18, sevenDayPercent: 5 } },
      'zh',
    );
    expect(seg).toBe('ctx 23% · 5h 18% · 7d 5%');
    expect(seg).not.toContain('159.9K');
    expect(seg).not.toContain('上下文');
  });

  it('omits 7d when only 5h is known; omits ctx when the statusline gave no context percent', () => {
    expect(cardUsageFooterSegment(
      { context: null, tokens: null, quota: { contextPercent: 23, fiveHourPercent: 18 } },
      'zh',
    )).toBe('ctx 23% · 5h 18%');
    // 无 contextPercent（例如窗口已滚动只剩重置时间）→ 落回 transcript 绝对值分支
    expect(cardUsageFooterSegment(
      { context: { usedTokens: 159_861, windowTokens: 258_400, percentUsed: 62 }, tokens: null, quota: { sevenDayPercent: 5 } },
      'zh',
    )).toBe('ctx 62% · 7d 5%');
    expect(cardUsageFooterSegment(
      { context: { usedTokens: 159_861 }, tokens: null, quota: { sevenDayPercent: 5 } },
      'zh',
    )).toBe('上下文 159.9K · 7d 5%');
    // quota 里一个可渲染字段都没有 → 与无 quota 相同
    expect(cardUsageFooterSegment(
      { context: null, tokens: null, quota: { fiveHourResetsAtMs: 1_788_000_000_000 } },
      'zh',
    )).toBeNull();
  });

  it('quota null / absent renders byte-identically to today', () => {
    const base = { context: { usedTokens: 80_700, windowTokens: 258_400, percentUsed: 31 }, tokens: { in: 1_400_000, out: 7_800 } };
    const today = cardUsageFooterSegment(base, 'zh');
    expect(today).toBe('上下文 80.7K/258.4K (31%)');
    expect(cardUsageFooterSegment({ ...base, quota: null }, 'zh')).toBe(today);
    expect(cardUsageFooterSegment({ ...base, quota: undefined }, 'zh')).toBe(today);
    const todayStreaming = cardUsageFooterSegment(base, 'zh', 'streaming');
    expect(todayStreaming).toBe('上下文 80.7K/258.4K (31%) · 累计 ↑1.4M ↓7.8K');
    expect(cardUsageFooterSegment({ ...base, quota: null }, 'zh', 'streaming')).toBe(todayStreaming);
    // 卡片级：footer 元素逐字节相同
    const cardWithout = buildMarkdownCard('hello', undefined, '', 'zh', undefined, 'filesystem', base);
    const cardWithNull = buildMarkdownCard('hello', undefined, '', 'zh', undefined, 'filesystem', { ...base, quota: null });
    expect(cardWithNull).toBe(cardWithout);
  });

  it('streaming variant keeps the three quota segments and appends 本轮 / 累计', () => {
    const seg = cardUsageFooterSegment(
      {
        context: { usedTokens: 159_861 },
        tokens: { in: 1_400_000, out: 7_800 },
        turnTokens: { in: 5_000, out: 1_200 },
        quota: { contextPercent: 23, fiveHourPercent: 18, sevenDayPercent: 5 },
      },
      'zh',
      'streaming',
    );
    expect(seg).toBe('ctx 23% · 5h 18% · 7d 5% · 本轮 ↑5K ↓1.2K · 累计 ↑1.4M ↓7.8K');
  });

  it('compact hint fires from quota.contextPercent (transcript has no window)', () => {
    const usage = { context: { usedTokens: 159_861 }, tokens: null, quota: { contextPercent: 91, fiveHourPercent: 18 } };
    expect(contextOverCompactThreshold(usage, 90)).toBe(true);
    expect(contextOverCompactThreshold(usage, 95)).toBe(false);
    expect(cardUsageFooterSegment(usage, 'zh', 'streaming', { compactHintThreshold: 90 }))
      .toBe('ctx 91% · 建议压缩 · 5h 18%');
    expect(cardUsageFooterSegment(usage, 'zh', 'streaming', { compactHintThreshold: 95 }))
      .toBe('ctx 91% · 5h 18%');
  });

  it('rounds and clamps quota percentages like the context percentage', () => {
    expect(cardUsageFooterSegment(
      { context: null, tokens: null, quota: { contextPercent: 23.6, fiveHourPercent: 140, sevenDayPercent: -1 } },
      'zh',
    )).toBe('ctx 24% · 5h 100%');
  });

  it('falls back to transcript/DB context.percentUsed when Antigravity statusline omits contextPercent (5h + 7d still render)', () => {
    const usage = {
      context: { usedTokens: 230_000, windowTokens: 1_000_000, percentUsed: 23 },
      tokens: { in: 300_000, out: 12_000 },
      quota: { fiveHourPercent: 21, sevenDayPercent: 7 },
    };
    expect(cardUsageFooterSegment(usage, 'zh', 'footer')).toBe('ctx 23% · 5h 21% · 7d 7%');
    expect(cardUsageFooterSegment(usage, 'zh', 'streaming')).toBe('ctx 23% · 5h 21% · 7d 7% · 累计 ↑300K ↓12K');
  });

  it('renders same-source token counts alongside percentage when quota includes contextUsedTokens', () => {
    const usage = {
      context: { usedTokens: 265_921 },
      tokens: { in: 8_100_000, out: 29_200 },
      turnTokens: { in: 2_700_000, out: 29_200 },
      quota: { contextPercent: 27, contextUsedTokens: 265_921, contextWindowTokens: 1_000_000, fiveHourPercent: 18 },
    };
    expect(cardUsageFooterSegment(usage, 'zh', 'footer')).toBe('ctx 265.9K/1M (27%) · 5h 18%');
    expect(cardUsageFooterSegment(usage, 'zh', 'streaming'))
      .toBe('ctx 265.9K/1M (27%) · 5h 18% · 本轮 ↑2.7M ↓29.2K · 累计 ↑8.1M ↓29.2K');
    // Without windowTokens, still renders `ctx <used> (<pct>%)`
    expect(cardUsageFooterSegment(
      { context: null, tokens: null, quota: { contextPercent: 27, contextUsedTokens: 265_921 } },
      'zh',
    )).toBe('ctx 265.9K (27%)');
    // Compact hint appends cleanly after token + percent form
    expect(cardUsageFooterSegment(
      { context: null, tokens: null, quota: { contextPercent: 91, contextUsedTokens: 910_000, contextWindowTokens: 1_000_000 } },
      'zh',
      'streaming',
      { compactHintThreshold: 90 },
    )).toBe('ctx 910K/1M (91%) · 建议压缩');
  });

  it('renders token-only quota (`contextUsedTokens` without percent/window) without dropping it or falling back to mismatched transcript', () => {
    // Only contextUsedTokens, no context -> renders `ctx 4.1K` (not null)
    expect(cardUsageFooterSegment(
      { context: null, tokens: null, quota: { contextUsedTokens: 4_096 } },
      'zh',
      'footer',
    )).toBe('ctx 4.1K');
    expect(cardUsageFooterSegment(
      { context: null, tokens: null, quota: { contextUsedTokens: 4_096, fiveHourPercent: 18 } },
      'zh',
      'footer',
    )).toBe('ctx 4.1K · 5h 18%');

    // Old/mismatched transcript present -> still renders same-source `ctx 4.1K`, never `上下文 265.9K` or `ctx 4.1K (27%)`
    const withStaleTranscript = {
      context: { usedTokens: 265_921, windowTokens: 1_000_000, percentUsed: 27 },
      tokens: null,
      quota: { contextUsedTokens: 4_096 },
    };
    expect(cardUsageFooterSegment(withStaleTranscript, 'zh', 'footer')).toBe('ctx 4.1K');
    expect(cardUsageFooterSegment(withStaleTranscript, 'zh', 'streaming')).toBe('ctx 4.1K');
    expect(contextOverCompactThreshold(withStaleTranscript, 20)).toBe(false);
  });

  it('formats compact quota reset countdowns cleanly across boundaries and drops invalid/elapsed timestamps', () => {
    const now = 1_800_000_000_000;
    expect(formatQuotaResetCountdown(undefined, now)).toBeUndefined();
    expect(formatQuotaResetCountdown(Number.NaN, now)).toBeUndefined();
    expect(formatQuotaResetCountdown(now, now)).toBeUndefined();
    expect(formatQuotaResetCountdown(now - 10_000, now)).toBeUndefined();
    expect(formatQuotaResetCountdown(now + 30_000, now)).toBe('<1m');
    expect(formatQuotaResetCountdown(now + 60_000, now)).toBe('1m');
    expect(formatQuotaResetCountdown(now + 42 * 60_000, now)).toBe('42m');
    expect(formatQuotaResetCountdown(now + 60 * 60_000, now)).toBe('1h');
    expect(formatQuotaResetCountdown(now + (4 * 60 + 17) * 60_000, now)).toBe('4h17m');
    expect(formatQuotaResetCountdown(now + (2 * 24 * 60 + 30) * 60_000, now)).toBe('2d');
    expect(formatQuotaResetCountdown(now + (3 * 24 + 23) * 3_600_000, now)).toBe('3d23h');
  });

  it('supports opt-in remaining percentage and reset countdown without changing default footer output', () => {
    const now = 1_800_000_000_000;
    const usage = {
      context: null,
      tokens: null,
      quota: {
        contextPercent: 23,
        fiveHourPercent: 2,
        fiveHourResetsAtMs: now + (4 * 60 + 17) * 60_000,
        sevenDayPercent: 83,
        sevenDayResetsAtMs: now + 2 * 24 * 3_600_000,
      },
    };
    // Default (both off): byte-identical used-percentage form with no countdown.
    expect(cardUsageFooterSegment(usage, 'zh', 'footer', { nowMs: now }))
      .toBe('ctx 23% · 5h 2% · 7d 83%');

    // Reset countdown only (used percentage + countdown).
    expect(cardUsageFooterSegment(usage, 'zh', 'footer', { includeQuotaReset: true, nowMs: now }))
      .toBe('ctx 23% · 5h 2% (4h17m) · 7d 83% (2d)');

    // Remaining percentage only (zh / en).
    expect(cardUsageFooterSegment(usage, 'zh', 'footer', { showQuotaRemaining: true, nowMs: now }))
      .toBe('ctx 23% · 5h 剩98% · 7d 剩17%');
    expect(cardUsageFooterSegment(usage, 'en', 'footer', { showQuotaRemaining: true, nowMs: now }))
      .toBe('ctx 23% · 5h 98% left · 7d 17% left');

    // Remaining percentage + reset countdown together (zh / en).
    expect(cardUsageFooterSegment(usage, 'zh', 'footer', { showQuotaRemaining: true, includeQuotaReset: true, nowMs: now }))
      .toBe('ctx 23% · 5h 剩98% (4h17m) · 7d 剩17% (2d)');
    expect(cardUsageFooterSegment(usage, 'en', 'footer', { showQuotaRemaining: true, includeQuotaReset: true, nowMs: now }))
      .toBe('ctx 23% · 5h 98% left (4h17m) · 7d 17% left (2d)');

    // Elapsed 5h reset timestamp is omitted while future 7d reset still renders; orphan reset without percent stays null.
    const partial = {
      context: null,
      tokens: null,
      quota: {
        fiveHourPercent: 2,
        fiveHourResetsAtMs: now - 5_000,
        sevenDayPercent: 83,
        sevenDayResetsAtMs: now + 2 * 24 * 3_600_000,
      },
    };
    expect(cardUsageFooterSegment(partial, 'zh', 'footer', { showQuotaRemaining: true, includeQuotaReset: true, nowMs: now }))
      .toBe('5h 剩98% · 7d 剩17% (2d)');
    expect(cardUsageFooterSegment(
      { context: null, tokens: null, quota: { fiveHourResetsAtMs: now + 3_600_000 } },
      'zh',
      'footer',
      { showQuotaRemaining: true, includeQuotaReset: true, nowMs: now },
    )).toBeNull();
  });
});

describe('unified diff reply cards', () => {
  const BASIC = '--- a/docs/stress_test.md\n+++ b/docs/stress_test.md\n@@ -1,3 +1,3 @@\n #文档\n-old_value\n+new_value\n \n';
  const panel = (card: any) => card.body.elements.find(e => e.tag === 'collapsible_panel');

  it('shares the ordinary card envelope and default configuration', () => {
    const result = buildDiffCard(parseUnifiedDiff(BASIC));
    expect(result.card).toEqual(createReplyCard(result.card.body.elements));
    expect(result.card.config).toEqual(createReplyCard([]).config);
    expect(result.bytes).toBe(Buffer.byteLength(JSON.stringify(result.card), 'utf8'));
  });

  it('renders summary tables through the same Markdown body builder', () => {
    const summary = '已修改。\n\n| 项目 | 状态 |\n| --- | --- |\n| 文档 | 已更新 |';
    const result = buildDiffCard(parseUnifiedDiff(BASIC), { summary });
    const summaryElements = buildCardBodyElements(summary);
    expect(result.card.body.elements.slice(0, summaryElements.length)).toEqual(summaryElements);
    expect(result.card.body.elements.some(element => element.tag === 'table')).toBe(true);
    expect(result.card.body.elements.some(element => element.tag === 'collapsible_panel')).toBe(true);
  });

  it.each(['#', '##'])('keeps %s summary headings displayable in final cards', heading => {
    const result = buildDiffCard(parseUnifiedDiff(BASIC), { summary: `${heading} 修改结果\n\n已更新需求。` });
    expect(result.card.body.elements[0]).toEqual({ tag: 'markdown', text_size: 'heading-2', content: '修改结果' });
    expect(customFinalCardError(result.card as unknown as Record<string, unknown>)).toBeUndefined();
    expect(JSON.stringify(result.card)).not.toContain('botmux_md_h');
    expect(JSON.stringify(result.card)).toContain('修改结果');
  });

  it('keeps visible rows from an explicitly incomplete hunk without treating them as full counts', () => {
    const prefix = '--- a/spec.md\n+++ b/spec.md\n@@ -1,3 +1,3 @@\n-old\n+new\n';
    expect(() => parseUnifiedDiff(prefix)).toThrow();
    const files = parseUnifiedDiff(prefix, { allowIncomplete: true });
    const result = buildDiffCard(files, { inputBytes: 3 * 1024 * 1024 });
    expect(result.statsScope).toBe('preview');
    expect(result.stats.added).toBe(1);
    expect(result.stats.removed).toBe(1);
    expect(JSON.stringify(result.card)).toContain('+new');
    expect(JSON.stringify(result.card)).toContain('-old');
    expect(JSON.stringify(result.card)).toContain('计数仅预览');
  });

  it('only relaxes EOF truncation and drops unfinished trailing file headers', () => {
    const prefix = BASIC + '--- a/later.md\n++';
    const files = parseUnifiedDiff(prefix, { allowIncomplete: true });
    expect(files).toHaveLength(1);
    expect(files[0].path).toBe('docs/stress_test.md');
    expect(() => parseUnifiedDiff('--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n!invalid\n', { allowIncomplete: true })).toThrow();
  });

  it('shows up to sixty preview rows and preserves part of a single very long line', () => {
    const input = '--- a/spec.md\n+++ b/spec.md\n@@ -0,0 +1,100 @@\n' + Array.from({ length: 100 }, (_, i) => '+requirement ' + i).join('\n') + '\n';
    const result = buildDiffCard(parseUnifiedDiff(input), { inputBytes: 3 * 1024 * 1024 });
    expect(result.preview.rows).toBe(60);
    expect(JSON.stringify(result.card)).toContain('diff 超限，仅显示前60行');
    expect(result.stats.added).toBe(59);
    const long = '--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n+first visible content ' + 'x'.repeat(20_000) + '\n';
    const line = buildDiffCard(parseUnifiedDiff(long));
    expect(JSON.stringify(line.card)).toContain('+first visible content');
    expect(JSON.stringify(line.card)).toContain('长行已截断');
    expect(line.bytes).toBeLessThanOrEqual(DIFF_PREVIEW_BUDGET_BYTES);
  });

  it('统一 diff 的真实计数、路径、上下文和空行', () => {
    const files = parseUnifiedDiff(BASIC);
    assert.equal(files[0].path, 'docs/stress_test.md');
    assert.equal(files[0].added, 1);
    assert.equal(files[0].removed, 1);
    const output = buildDiffCard(files);
    assert.match(panel(output.card).header.title.content, /stress\\_test/);
    assert.match(panel(output.card).elements[0].content, /color='green'>\+new\\_value/);
    assert.match(panel(output.card).elements[0].content, /color='grey'>·<\/font>/);
    assert.equal(panel(output.card).expanded, false);
  });

  it('像文件头一样的新增/删除内容仍算真实内容行', () => {
    const files = parseUnifiedDiff('--- a/x\n+++ b/x\n@@ -1 +1 @@\n----old\n++++new\n');
    assert.equal(files[0].added, 1);
    assert.equal(files[0].removed, 1);
    assert.equal(files[0].rows[2].text, '+++new');
  });

  it('转义 font 字面文本、反斜杠、Markdown 和实体，保留缩进', () => {
    const files = parseUnifiedDiff('--- a/x\n+++ b/x\n@@ -1 +1 @@\n-\told\n+    <font color="red"> _x_ &nbsp; \\\n');
    const content = panel(buildDiffCard(files).card).elements[0].content;
    assert.match(content, /\+&nbsp;&nbsp;&nbsp;&nbsp;\\<font/);
    assert.match(content, /-(&nbsp;){4}old/);
    assert.match(content, /\\_x\\_/);
    assert.ok(content.includes('&amp;nbsp;'));
    assert.ok(content.includes('\\\\'));
    assert.ok(!content.includes('<font color="red">'));
  });

  it('Git 八进制 UTF-8 quoted 路径可读，时间戳不混入路径', () => {
    const encoded = [...Buffer.from('文档/说明.md')].map(byte => '\\' + byte.toString(8).padStart(3, '0')).join('');
    const files = parseUnifiedDiff(`--- "a/${encoded}"\n+++ "b/${encoded}"\n@@ -1 +1 @@\n-a\n+b\n`);
    assert.equal(files[0].path, '文档/说明.md');
    const timestamp = parseUnifiedDiff('--- old file.md\t2026-01-01\n+++ new file.md\t2026-01-02\n@@ -1 +1 @@\n-a\n+b\n');
    assert.equal(timestamp[0].path, 'new file.md');
  });

  it('新增、删除、多文件与多个 hunk 的计数', () => {
    const input = '--- /dev/null\n+++ b/new.md\n@@ -0,0 +1,2 @@\n+one\n+two\n--- a/old.md\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n--- a/third.md\n+++ b/third.md\n@@ -1 +1 @@\n-a\n+b\n@@ -3 +3 @@\n-c\n+d\n';
    const output = buildDiffCard(parseUnifiedDiff(input));
    assert.deepEqual(output.stats, {files: 3, added: 4, removed: 3});
    assert.match(output.card.body.elements[1].elements[0].content, /新增文件/);
  });

  it('No newline 标记、CRLF、rename、mode 和 binary 元数据', () => {
    const newline = parseUnifiedDiff('--- a/x\r\n+++ b/x\r\n@@ -1 +1 @@\r\n-a\r\n\\ No newline at end of file\r\n+b\r\n\\ No newline at end of file\r\n');
    assert.equal(newline[0].rows.filter(row => row.kind === '\\').length, 2);
    const rename = parseUnifiedDiff('diff --git a/old.md b/new.md\nsimilarity index 100%\nrename from old.md\nrename to new.md\nold mode 100644\nnew mode 100755\n');
    assert.equal(rename[0].path, 'new.md');
    assert.equal(rename[0].notes.length, 4);
    const binary = parseUnifiedDiff('diff --git a/img.png b/img.png\nBinary files a/img.png and b/img.png differ\n');
    assert.match(panel(buildDiffCard(binary).card).elements[0].content, /二进制/);
  });

  it('截断长 Unicode 预览，保留真实计数和 hunk 定位', () => {
    const input = '--- /dev/null\n+++ b/large.md\n@@ -0,0 +1,100 @@\n' + Array.from({length: 100}, (_, i) => '+' + i + '中'.repeat(1_000)).join('\n') + '\n';
    const output = buildDiffCard(parseUnifiedDiff(input));
    assert.equal(output.stats.added, 100);
    assert.equal(output.preview.truncated, true);
    assert.ok(output.bytes <= DIFF_PREVIEW_BUDGET_BYTES);
    assert.match(panel(output.card).elements[0].content, /@@ -0,0 \+1,100 @@/);
    assert.match(panel(output.card).header.title.content, /\+100/);
    assert.deepEqual(JSON.parse(JSON.stringify(output.card)), output.card);
  });

  it('过多文件/过长路径也受整卡预算约束', () => {
    const input = Array.from({length: 40}, (_, i) => `--- a/${i}\n+++ b/${i}\n@@ -1 +1 @@\n-a\n+b\n`).join('');
    const output = buildDiffCard(parseUnifiedDiff(input));
    assert.equal(output.stats.files, 40);
    assert.ok(output.preview.omittedFiles >= 20);
    const giant = parseUnifiedDiff(`--- a/x\n+++ b/${'x'.repeat(30_000)}\n@@ -1 +1 @@\n-a\n+b\n`);
    assert.ok(buildDiffCard(giant).bytes <= DIFF_PREVIEW_BUDGET_BYTES);
  });

  it('无差异、非法 diff、hunk 不完整和参数边界', () => {
    assert.equal(buildDiffCard(parseUnifiedDiff('')).stats.files, 0);
    for (const input of ['not a diff', '--- a/x\n@@ -1 +1 @@\n-a\n+b\n', '--- a/x\n+++ b/x\n@@ -1,2 +1 @@\n-a\n+b\n', '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n+extra\n']) assert.throws(() => parseUnifiedDiff(input));
    const oversizedValidDiff = '--- a/spec.md\n+++ b/spec.md\n@@ -0,0 +1 @@\n+' + 'x'.repeat(2 * 1024 * 1024) + '\n';
    assert.throws(() => parseUnifiedDiff(oversizedValidDiff), /diff 输入超过 2MiB/);
    assert.throws(() => buildDiffCard([], {maxLines: 0}));
    assert.throws(() => buildDiffCard([], {summary: '中'.repeat(1_400)}));
  });
});
