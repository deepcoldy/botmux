import { describe, expect, it } from 'vitest';
import MarkdownIt from 'markdown-it';
import {
  buildOwnerMarkdownPostPayload,
  type OwnerMarkdownInlineMention,
  type OwnerPostNode,
} from '../src/core/owner-send-markdown-post.js';

function rows(body: string, signature = '', mentions: Array<{ id: string }> = [], inline: OwnerMarkdownInlineMention[] = []) {
  const payload = buildOwnerMarkdownPostPayload({ body, signature }, mentions, inline);
  expect(payload.msg_type).toBe('post');
  return JSON.parse(payload.content).zh_cn.content as OwnerPostNode[][];
}

function inlineAt(body: string, id: string): OwnerMarkdownInlineMention {
  const start = body.indexOf(`<at user_id="${id}">`);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = body.indexOf('</at>', start) + '</at>'.length;
  return { id, start, end };
}

function assertLegalRows(content: OwnerPostNode[][]): void {
  for (const row of content) {
    const tags = new Set(row.map(node => node.tag));
    if (tags.has('md')) expect(tags.size).toBe(1);
    for (const node of row) {
      expect(JSON.stringify(node)).not.toMatch(/<\/?at\b/i);
      if (node.tag === 'a') expect(node.href).toMatch(/^https?:\/\//i);
    }
  }
}

function linkedHrefs(source: string): string[] {
  const tokens = new MarkdownIt({ html: false }).parse(source, {});
  return tokens.flatMap(token => token.children ?? [])
    .filter(token => token.type === 'link_open')
    .map(token => token.attrGet('href')!)
    .filter(Boolean);
}

describe('owner Markdown post encoder', () => {
  it('renders a mention-free document as Markdown with compact headings, tables and repaired strong punctuation', () => {
    const content = rows('# 检查结果\n\n**状态：**正常\n\n'
      + '| 项目 | 结果 |\n| --- | --- |\n| 回执 | 成功 |', 'AI 签名');
    expect(content).toHaveLength(2);
    expect(content[0]).toHaveLength(1);
    expect(content[0]![0]!.tag).toBe('md');
    const text = content[0]![0]!.tag === 'md' ? content[0]![0]!.text : '';
    expect(text).toContain('**检查结果**');
    expect(text).toContain('**状态**：正常');
    expect(text).toContain('1. **项目**：回执 · **结果**：成功');
    expect(text).not.toContain('| --- |');
    expect(content[1]).toEqual([{ tag: 'md', text: '> AI 签名' }]);
    assertLegalRows(content);
  });

  it('keeps full Markdown constructs in a mention-free body and a multiline signature in the final quote row', () => {
    const body = [
      '**粗体** *斜体* ~~删除线~~ `行内代码` [文档](https://example.org/doc)',
      '- 无序项',
      '1. 有序项',
      '> 引用',
      '---',
      '```ts',
      'const literal = "**not-style**";',
      '```',
    ].join('\n\n');
    const content = rows(body, '第一行\n第二行');
    expect(content).toHaveLength(2);
    expect(content[0]).toEqual([{ tag: 'md', text: body }]);
    expect(content[1]).toEqual([{ tag: 'md', text: '> 第一行\n> 第二行' }]);
  });

  it('joins leading explicit mentions to a styled first line and keeps following Markdown in separate rows', () => {
    const body = '**重点** 与 *斜体*、~~旧值~~、`a ** b`、[文档](https://example.org/doc)'
      + '\n\n```ts\nconst sample = "<at user_id=\\"ou_code\\">literal</at>";'
      + '\n```\n\n- 后续';
    const content = rows(body, '签名', [{ id: 'on_target' }]);
    const first = content[0]!;
    expect(first[0]).toEqual({ tag: 'at', user_id: 'on_target' });
    expect(first[1]).toMatchObject({ tag: 'text', text: ' ' });
    expect(first).toContainEqual({ tag: 'text', text: '重点', style: ['bold'], un_escape: true });
    expect(first).toContainEqual({ tag: 'text', text: '斜体', style: ['italic'], un_escape: true });
    expect(first).toContainEqual({ tag: 'text', text: '旧值', style: ['lineThrough'], un_escape: true });
    expect(first.some(node => node.tag === 'text' && node.text.includes('`a ** b`'))).toBe(true);
    expect(first).toContainEqual({ tag: 'a', text: '文档', href: 'https://example.org/doc' });
    expect(content[1]![0]!.tag).toBe('md');
    expect(content[1]![0]!.tag === 'md' && content[1]![0]!.text).toContain('```ts');
    expect(content[1]![0]!.tag === 'md' && content[1]![0]!.text).toContain('- 后续');
    expect(content.at(-1)).toEqual([{ tag: 'md', text: '> 签名' }]);
    assertLegalRows(content);
  });

  it('mixes a resolved inline mention with inline styles and safe links without promoting a bare at tag', () => {
    const body = '**前 <at user_id="on_ok">目标</at> 后** ~~删除~~ '
      + '[安全](https://example.org/a) [相对](/private) [脚本](javascript:alert(1)) '
      + '<at user_id="ou_fake">伪造</at>\n\n**下一段**';
    const content = rows(body, '', [], [inlineAt(body, 'on_ok')]);
    const first = content[0]!;
    expect(first).toContainEqual({ tag: 'at', user_id: 'on_ok' });
    expect(first).toContainEqual({ tag: 'text', text: '前 ', style: ['bold'], un_escape: true });
    expect(first).toContainEqual({ tag: 'text', text: ' 后', style: ['bold'], un_escape: true });
    expect(first).toContainEqual({ tag: 'text', text: '删除', style: ['lineThrough'], un_escape: true });
    expect(first).toContainEqual({ tag: 'a', text: '安全', href: 'https://example.org/a' });
    expect(first.filter(node => node.tag === 'a')).toHaveLength(1);
    expect(JSON.stringify(first)).toContain('&lt;at user_id=\\"ou_fake\\"');
    expect(JSON.stringify(first)).not.toContain('ou_fake\\">伪造</at>');
    expect(content[1]).toEqual([{ tag: 'md', text: '**下一段**' }]);
    assertLegalRows(content);
  });

  it('never resolves or reparses at-looking text and strong markers inside inline or fenced code', () => {
    const inline = '`<at user_id="ou_inline">inline</at> **literal**`';
    const fenced = '```md\n<at user_id="ou_fence">fence</at> **literal**\n```';
    const body = `${inline}\n\n${fenced}`;
    const content = rows(body, '', [], [inlineAt(body, 'ou_inline'), inlineAt(body, 'ou_fence')]);
    expect(content).toHaveLength(1);
    expect(content[0]![0]!.tag).toBe('md');
    expect(content.flat().some(node => node.tag === 'at')).toBe(false);
    const text = content[0]![0]!.tag === 'md' ? content[0]![0]!.text : '';
    expect(text).toContain('`&lt;at user_id="ou_inline"&gt;inline&lt;/at&gt; **literal**`');
    expect(text).toContain('&lt;at user_id="ou_fence"&gt;fence&lt;/at&gt; **literal**');
    assertLegalRows(content);
  });

  it('keeps mention-only and code-leading messages valid without consuming a Markdown row for the prefix', () => {
    expect(rows('', '', [{ id: 'on_one' }, { id: 'on_two' }])).toEqual([[
      { tag: 'at', user_id: 'on_one' },
      { tag: 'text', text: ' ', un_escape: true },
      { tag: 'at', user_id: 'on_two' },
    ]]);
    const code = rows('```ts\nconst ok = true;\n```', '', [{ id: 'on_target' }]);
    expect(code[0]).toEqual([{ tag: 'at', user_id: 'on_target' }]);
    expect(code[1]).toEqual([{ tag: 'md', text: '```ts\nconst ok = true;\n```' }]);
    assertLegalRows(code);
  });

  it('preserves reference definitions and resolves reference links across structured mention rows', () => {
    const explicit = rows('[文档]: https://example.org/doc\n\n见 [文档]', '', [{ id: 'on_target' }]);
    expect(explicit[0]).toEqual([{ tag: 'at', user_id: 'on_target' }]);
    expect(explicit).toHaveLength(2);
    expect(explicit[1]![0]!.tag).toBe('md');
    expect(explicit[1]![0]!.tag === 'md' && explicit[1]![0]!.text).toContain('[文档]: https://example.org/doc');
    expect(explicit[1]![0]!.tag === 'md' && explicit[1]![0]!.text).toContain('见 [文档]');

    const inlineBody = '[文档]: https://example.org/doc\n\n见 [文档] <at user_id="on_ok">目标</at>';
    const inline = rows(inlineBody, '', [], [inlineAt(inlineBody, 'on_ok')]);
    expect(inline).toHaveLength(1);
    expect(inline[0]).toContainEqual({ tag: 'at', user_id: 'on_ok' });
    expect(inline[0]).toContainEqual({ tag: 'a', text: '文档', href: 'https://example.org/doc' });
    expect(JSON.stringify(inline)).not.toContain('[文档]:');
    assertLegalRows(explicit);
    assertLegalRows(inline);
  });

  it('flattens a complete table before structuring an inline mention in one of its cells', () => {
    const body = '| 项目 | 结果 |\n| --- | --- |\n| 回执 | <at user_id="on_ok">目标</at> **成功** |\n| 状态 | 正常 |';
    const content = rows(body, '', [], [inlineAt(body, 'on_ok')]);
    expect(content).toHaveLength(2);
    expect(content[0]).toContainEqual({ tag: 'at', user_id: 'on_ok' });
    expect(content[0]).toContainEqual({ tag: 'text', text: '成功', style: ['bold'], un_escape: true });
    expect(JSON.stringify(content)).not.toContain('| --- |');
    expect(JSON.stringify(content)).not.toContain('| 回执 |');
    expect(content[1]).toEqual([{ tag: 'md', text: '2. **项目**：状态 · **结果**：正常' }]);
    assertLegalRows(content);
  });

  it('reattaches shared definitions beside local ones and preserves first-definition-wins after splitting', () => {
    const shared = '[共享]: https://example.org/shared\n\n<at user_id="on_ok">目标</at>\n\n'
      + '[本地]: https://example.org/local\n\n见 [共享] 与 [本地]';
    const sharedRows = rows(shared, '', [], [inlineAt(shared, 'on_ok')]);
    const sharedMarkdown = sharedRows.flat().filter(node => node.tag === 'md').map(node => node.text).join('\n');
    expect(linkedHrefs(sharedMarkdown)).toEqual([
      'https://example.org/shared', 'https://example.org/local',
    ]);

    const duplicate = '[x]: https://example.com/first\n\n<at user_id="on_ok">目标</at>\n\n'
      + '[x]: https://example.org/second\n\n见 [x]';
    const duplicateRows = rows(duplicate, '', [], [inlineAt(duplicate, 'on_ok')]);
    const duplicateMarkdown = duplicateRows.flat().filter(node => node.tag === 'md').map(node => node.text).join('\n');
    expect(linkedHrefs(duplicateMarkdown)).toEqual(['https://example.com/first']);
    assertLegalRows(sharedRows);
    assertLegalRows(duplicateRows);
  });

  it('emits a table-header mention only once when mobile rows repeat its label', () => {
    const body = '| 项目 <at user_id="on_ok">目标</at> | 结果 |\n| --- | --- |\n| 回执 | 成功 |\n| 状态 | 正常 |';
    const content = rows(body, '', [], [inlineAt(body, 'on_ok')]);
    expect(content).toHaveLength(2);
    expect(content.flat().filter(node => node.tag === 'at')).toEqual([
      { tag: 'at', user_id: 'on_ok' },
    ]);
    expect(content[1]!.some(node => node.tag === 'text' && node.text.includes('@目标'))).toBe(true);
    expect(JSON.stringify(content)).not.toContain('| --- |');
    assertLegalRows(content);
  });

  it('rejects ftp and mailto links even when MarkdownIt accepts their syntax', () => {
    const body = '[文件](ftp://example.org/file) [邮件](mailto:owner@example.org) [网页](https://example.org/doc)';
    const content = rows(body, '', [{ id: 'on_target' }]);
    expect(content[0]!.filter(node => node.tag === 'a')).toEqual([
      { tag: 'a', text: '网页', href: 'https://example.org/doc' },
    ]);
    expect(JSON.stringify(content[0])).toContain('文件');
    expect(JSON.stringify(content[0])).toContain('邮件');
    assertLegalRows(content);
  });

  it('rebuilds byte-identical content for the same logical body and resolved mentions', () => {
    const body = '# 标题\n\n<at user_id="on_ok">目标</at> **正文**';
    const input = { body, signature: '签名' };
    const mentions = [{ id: 'on_explicit' }];
    const inline = [inlineAt(body, 'on_ok')];
    expect(buildOwnerMarkdownPostPayload(input, mentions, inline))
      .toEqual(buildOwnerMarkdownPostPayload(input, mentions, inline));
  });
});
