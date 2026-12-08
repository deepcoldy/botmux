import { describe, expect, it } from 'vitest';
import MarkdownIt from 'markdown-it';
import type Token from 'markdown-it/lib/token.mjs';
import { formatShortUrlLabel, protectCardMarkdownUrls } from '../src/im/lark/card-markdown-urls.js';
import { buildCanonicalFinalReplyCard, buildCardBodyElements } from '../src/im/lark/md-card.js';
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';

const md = new MarkdownIt({ html: false, linkify: false });
const fence = '```';

function parsedLinks(text: string): Array<{ href: string; label: string; hasEm: boolean }> {
  const results: Array<{ href: string; label: string; hasEm: boolean }> = [];
  for (const token of md.parse(text, {})) {
    if (token.type !== 'inline' || !token.children) continue;
    let current: { href: string; label: string; hasEm: boolean } | null = null;
    for (const child of token.children as Token[]) {
      if (child.type === 'link_open') {
        current = { href: child.attrGet('href') ?? '', label: '', hasEm: false };
      } else if (child.type === 'link_close' && current) {
        results.push(current);
        current = null;
      } else if (current) {
        if (child.type === 'em_open' || child.type === 'strong_open' || child.type === 's_open') {
          current.hasEm = true;
        } else if (child.type === 'text' || child.type === 'code_inline') {
          current.label += child.content;
        }
      }
    }
  }
  return results;
}

function hasAnyEmphasis(text: string): boolean {
  for (const token of md.parse(text, {})) {
    if (token.type !== 'inline' || !token.children) continue;
    for (const child of token.children as Token[]) {
      if (child.type === 'em_open' || child.type === 's_open') return true;
    }
  }
  return false;
}

function rawLinkLabels(text: string): string[] {
  const labels: string[] = [];
  for (const match of text.matchAll(/\[([^\]\r\n]+)\]\([^)\r\n]+\)/g)) {
    labels.push(match[1]!);
  }
  return labels;
}

function collectMarkdownContents(card: Record<string, any>): string[] {
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== 'object') return;
    const record = node as Record<string, any>;
    if (record.tag === 'markdown' && typeof record.content === 'string') {
      out.push(record.content);
    }
    if (record.tag === 'table' && Array.isArray(record.rows)) {
      for (const row of record.rows) {
        if (row && typeof row === 'object') {
          for (const val of Object.values(row)) {
            if (typeof val === 'string') out.push(val);
          }
        }
      }
    }
    for (const key of ['body', 'elements', 'columns', 'extra']) {
      if (record[key]) walk(record[key]);
    }
  };
  walk(card);
  return out;
}

describe('protectCardMarkdownUrls: protects Feishu Card 2.0 HTTP(S) links without backslash clutter', () => {
  const complexPlotUrl =
    'https://example.com/web/plot/metrics#now-24h,now,,,,,,,region-a,false,,;avg:store:[group.item]metric.net_tcp_rate.mt{_env=,dc=}{_svc=literal_or(app.search),_cluster=literal_or(main),_flag=literal_or(0)}[tx_byte_ps];0';

  it('percent-encodes special characters in explicit [title](url) destinations while keeping the title clean', () => {
    const input = `[服务出口带宽（分 env/dc）](${complexPlotUrl})`;
    const output = protectCardMarkdownUrls(input);
    const links = parsedLinks(output);
    expect(links).toHaveLength(1);
    expect(links[0]!.label).toBe('服务出口带宽（分 env/dc）');
    expect(links[0]!.label).not.toContain('\\');
    expect(rawLinkLabels(output)).toEqual(['服务出口带宽（分 env/dc）']);
    expect(links[0]!.hasEm).toBe(false);
    expect(hasAnyEmphasis(output)).toBe(false);
    // Destination has no raw Markdown-special or link-breaking characters after authority.
    expect(links[0]!.href).not.toMatch(/[_*~()[\]{}\\|^\s<>"`]/);
    expect(decodeURIComponent(links[0]!.href)).toBe(complexPlotUrl);
    // Idempotent on second pass.
    expect(protectCardMarkdownUrls(output)).toBe(output);
  });

  it('preserves optional title attributes on explicit Markdown links', () => {
    const url = 'https://example.com/plot#a{_env=,dc=}(foo)[y]~1*2';
    const input = `[监控图](${url} "24h trend")`;
    const output = protectCardMarkdownUrls(input);
    const links = parsedLinks(output);
    expect(links).toHaveLength(1);
    expect(links[0]!.label).toBe('监控图');
    expect(decodeURIComponent(links[0]!.href)).toBe(url);
    expect(output).toContain('"24h trend")');
    expect(protectCardMarkdownUrls(output)).toBe(output);
  });

  it('rewrites a bare URL with special characters into a short readable title link without backslashes or italics', () => {
    const output = protectCardMarkdownUrls(complexPlotUrl);
    const links = parsedLinks(output);
    expect(links).toHaveLength(1);
    expect(links[0]!.label).toBe('example.com/…/metrics');
    expect(links[0]!.label).not.toContain('\\');
    expect(rawLinkLabels(output)).toEqual(['example.com/…/metrics']);
    expect(links[0]!.hasEm).toBe(false);
    expect(hasAnyEmphasis(output)).toBe(false);
    expect(links[0]!.href).not.toMatch(/[_*~()[\]{}\\|^\s<>"`]/);
    expect(decodeURIComponent(links[0]!.href)).toBe(complexPlotUrl);
    expect(protectCardMarkdownUrls(output)).toBe(output);
  });

  it('formats short labels cleanly across path depths and unsafe last segments', () => {
    expect(formatShortUrlLabel('https://example.com/web/plot/metrics#a_b')).toBe('example.com/…/metrics');
    expect(formatShortUrlLabel('https://example.com/plot#a{_env=,dc=}')).toBe('example.com/plot');
    expect(formatShortUrlLabel('https://example.com/#a{_env=,dc=}')).toBe('example.com');
    expect(formatShortUrlLabel('https://example.com/path/foo_bar_baz?a_b=1')).toBe('example.com/…');
    expect(formatShortUrlLabel('http://[2001:db8::1]:8080/metrics?a_b=1')).toBe('2001:db8::1:8080/metrics');
    // Never emits backslashes or Markdown syntax characters.
    for (const sample of [
      'https://example.com/web/plot/metrics#a_b',
      'https://example.com/path/foo_bar_baz?a_b=1',
      'https://example.com/users/~alice/doc~v2',
      'https://example.com/search?q=*wild*&k=**bold**',
      'http://[2001:db8::1]:8080/metrics?a_b=1',
    ]) {
      const label = formatShortUrlLabel(sample);
      expect(label).not.toMatch(/[\\`*_~[\](){}<>|]/);
    }
  });

  it('preserves surrounding prose, CJK punctuation, and outer parentheses around bare URLs', () => {
    const url = 'https://example.com/plot#a,b;avg:x{_env=,dc=}[y](z)';
    const input = `监控图见 ${url}，另见（${url}）和(${url})。`;
    const output = protectCardMarkdownUrls(input);
    const links = parsedLinks(output);
    expect(links).toHaveLength(3);
    expect(hasAnyEmphasis(output)).toBe(false);
    for (const link of links) {
      expect(link.label).toBe('example.com/plot');
      expect(link.label).not.toContain('\\');
      expect(link.hasEm).toBe(false);
      expect(decodeURIComponent(link.href)).toBe(url);
    }
    expect(output).toContain('监控图见 [example.com/plot](');
    expect(output).toContain(')，另见（[example.com/plot](');
    expect(output).toContain('）和([example.com/plot](');
    expect(output.endsWith('))。')).toBe(true);
  });

  it('leaves plain bare URLs and plain Markdown links without special characters untouched', () => {
    const plain = [
      'Visit https://example.com/docs/guide?page=1&lang=zh#section-2 for details.',
      'Or see [Guide](https://example.com/docs/guide?page=1#section-2).',
    ].join('\n');
    expect(protectCardMarkdownUrls(plain)).toBe(plain);
  });

  it('protects bare URLs containing underscores, asterisks, or tildes with clean labels', () => {
    for (const url of [
      'https://example.com/path/foo_bar_baz?a_b=1&c_d=2',
      'https://example.com/search?q=*wild*&k=**bold**',
      'https://example.com/users/~alice/doc~v2',
    ]) {
      const output = protectCardMarkdownUrls(`See ${url} now.`);
      const links = parsedLinks(output);
      expect(links).toHaveLength(1);
      expect(links[0]!.label).not.toContain('\\');
      expect(links[0]!.hasEm).toBe(false);
      expect(hasAnyEmphasis(output)).toBe(false);
      expect(links[0]!.href).not.toMatch(/[_*~()[\]{}\\|^\s<>"`]/);
      expect(decodeURIComponent(links[0]!.href)).toBe(url);
      expect(protectCardMarkdownUrls(output)).toBe(output);
    }
  });

  it('keeps IPv6 literal host brackets intact in destination while keeping the short label bracket-free', () => {
    const url = 'http://[2001:db8::1]:8080/metrics?a_b=1';
    const output = protectCardMarkdownUrls(`Endpoint: ${url}`);
    const links = parsedLinks(output);
    expect(links).toHaveLength(1);
    expect(links[0]!.label).toBe('2001:db8::1:8080/metrics');
    expect(links[0]!.label).not.toContain('\\');
    expect(output).toContain('](http://[2001:db8::1]:8080/metrics?a%5Fb=1)');
  });

  it('encodes Markdown-breaking chars absorbed into the authority and stays idempotent', () => {
    // A bare-URL scan can absorb an unmatched opening bracket sitting right
    // after the host (clipped text or unpaired prose punctuation). Leaving it
    // raw made the generated `[label](href)` swallow the link's own closing
    // paren on the next pass and produced nested links.
    const cases: Array<[string, string]> = [
      ['https://example.com(', '[link](https://example.com%28)'],
      [',https://example.com(', ',[link](https://example.com%28)'],
      ['https://example.com(a_b)', '[link](https://example.com%28a%5Fb%29)'],
      ['see https://example.com(a_b', 'see [link](https://example.com%28a%5Fb)'],
    ];
    for (const [input, expected] of cases) {
      const output = protectCardMarkdownUrls(input);
      expect(output).toBe(expected);
      expect(protectCardMarkdownUrls(output)).toBe(output);
      const links = parsedLinks(output);
      expect(links).toHaveLength(1);
      expect(links[0]!.hasEm).toBe(false);
      expect(hasAnyEmphasis(output)).toBe(false);
    }
    // The IPv6 literal brackets in the authority stay raw even though other
    // authority characters are now encoded.
    const ipv6 = protectCardMarkdownUrls('http://[2001:db8::1]:8080/metrics?a_b=1');
    expect(ipv6).toContain('](http://[2001:db8::1]:8080/metrics?a%5Fb=1)');
    expect(protectCardMarkdownUrls(ipv6)).toBe(ipv6);
  });

  it('stays correct and idempotent on long runs of unmatched brackets', () => {
    const input = `${'['.repeat(4000)} https://example.com/a_b ${']'.repeat(4000)}`;
    const output = protectCardMarkdownUrls(input);
    expect(protectCardMarkdownUrls(output)).toBe(output);
    expect(output.startsWith('['.repeat(4000))).toBe(true);
    expect(output).toContain('[example.com/…](https://example.com/a%5Fb)');
    expect(parsedLinks(output)).toHaveLength(1);
  });

  it('does not double-encode already percent-encoded sequences', () => {
    const url = 'https://example.com/search?q=hello%20world&filter=a_b(1)';
    const output = protectCardMarkdownUrls(url);
    const links = parsedLinks(output);
    expect(links).toHaveLength(1);
    expect(links[0]!.label).toBe('example.com/search');
    expect(links[0]!.href).toBe('https://example.com/search?q=hello%20world&filter=a%5Fb%281%29');
  });

  it('does not swallow matching emphasis wrappers around a bare URL', () => {
    const input = '**https://example.com/a_b** and ~~https://example.com/c_d~~';
    const output = protectCardMarkdownUrls(input);
    const links = parsedLinks(output);
    expect(links).toHaveLength(2);
    expect(decodeURIComponent(links[0]!.href)).toBe('https://example.com/a_b');
    expect(decodeURIComponent(links[1]!.href)).toBe('https://example.com/c_d');
    expect(output).toBe(
      '**[example.com/…](https://example.com/a%5Fb)** and ~~[example.com/…](https://example.com/c%5Fd)~~',
    );
  });

  it('leaves fenced code blocks, indented code blocks, and inline code spans untouched', () => {
    const url = 'https://example.com/plot#a,b;avg:x{_env=,dc=}[y]';
    const input = [
      `Inline: \`${url}\` and \`\`code [t](${url}) here\`\``,
      '',
      `${fence}text`,
      url,
      `[Title](${url})`,
      fence,
      '',
      '    ' + url,
      '',
      `${fence}bash`,
      `# unclosed fence still protects ${url}`,
    ].join('\n');
    expect(protectCardMarkdownUrls(input)).toBe(input);
  });

  it('leaves multi-line inline code spans untouched', () => {
    const url = 'https://example.com/plot#a{_env=,dc=}[y]';
    const input = `Check \`first line\n${url}\n[Title](${url})\nlast line\` done.`;
    expect(protectCardMarkdownUrls(input)).toBe(input);
  });

  it('leaves images, reference links, reference definitions, angle-bracket autolinks, and tags untouched', () => {
    const url = 'https://example.com/plot#a{_env=,dc=}(foo)[y]';
    const input = [
      `![Chart](https://example.com/img_a_(1).png)`,
      `[Ref Label][ref1]`,
      `<${url}>`,
      `<a href="${url}">link</a>`,
      `<link url='${url}'>open</link>`,
      '',
      `[ref1]: ${url}`,
      `[ref2]:`,
      `  ${url}`,
    ].join('\n');
    expect(protectCardMarkdownUrls(input)).toBe(input);
  });

  it('handles both explicit links and bare URLs inside GFM table cells without breaking columns', () => {
    const url = 'https://example.com/web/plot/metrics#a,b;avg:x{_env=,dc=}[y]';
    const input = [
      '| Item | Link | Note |',
      '| --- | --- | --- |',
      `| Explicit | [出口带宽](${url}) | ok |`,
      `| Bare | ${url} | ok |`,
      `| Tight |${url}|ok|`,
    ].join('\n');
    const elements = buildCardBodyElements(input);
    const table = elements.find((el: any) => el.tag === 'table');
    expect(table).toBeTruthy();
    expect(table.rows).toHaveLength(3);
    expect(table.rows[0].c2).toBe('ok');
    expect(table.rows[1].c2).toBe('ok');
    expect(table.rows[2].c2).toBe('ok');

    const explicitLinks = parsedLinks(table.rows[0].c1);
    expect(explicitLinks).toHaveLength(1);
    expect(explicitLinks[0]!.label).toBe('出口带宽');
    expect(explicitLinks[0]!.label).not.toContain('\\');
    expect(explicitLinks[0]!.hasEm).toBe(false);
    expect(decodeURIComponent(explicitLinks[0]!.href)).toBe(url);

    for (const row of table.rows.slice(1)) {
      const links = parsedLinks(row.c1);
      expect(links).toHaveLength(1);
      expect(links[0]!.label).toBe('example.com/…/metrics');
      expect(links[0]!.label).not.toContain('\\');
      expect(links[0]!.hasEm).toBe(false);
      expect(decodeURIComponent(links[0]!.href)).toBe(url);
    }
  });

  it('wires through buildCardBodyElements, buildCanonicalFinalReplyCard, and buildTurnReplyCard', () => {
    const body = [
      `显式链接：[核心指标（分 env/dc）](${complexPlotUrl})`,
      `**监控链接：**${complexPlotUrl}`,
    ].join('\n');
    const card = JSON.parse(buildCanonicalFinalReplyCard({ markdown: body }));
    const mdText = collectMarkdownContents(card).join('\n');
    const bodyLinks = parsedLinks(mdText).filter(link => link.href.startsWith('https://example.com/'));
    expect(bodyLinks).toHaveLength(2);
    expect(bodyLinks[0]!.label).toBe('核心指标（分 env/dc）');
    expect(bodyLinks[1]!.label).toBe('example.com/…/metrics');
    for (const link of bodyLinks) {
      expect(link.label).not.toContain('\\');
      expect(link.hasEm).toBe(false);
      expect(decodeURIComponent(link.href)).toBe(complexPlotUrl);
    }
    expect(hasAnyEmphasis(mdText)).toBe(false);
    expect(mdText).toContain('**监控链接**：[example.com/…/metrics](');

    const turnCard = JSON.parse(buildTurnReplyCard({
      turnId: 'turn_1',
      phase: 'working',
      progress: [`检查指标：${complexPlotUrl}`],
      tools: [],
      startedAtMs: 1_000,
    }, {
      locale: 'zh',
      showProcess: true,
      showToolResults: false,
      canStop: false,
    }));
    const turnMd = collectMarkdownContents(turnCard).join('\n');
    const turnLinks = parsedLinks(turnMd);
    expect(turnLinks.some(
      link => link.label === 'example.com/…/metrics'
        && !link.label.includes('\\')
        && !link.hasEm
        && decodeURIComponent(link.href) === complexPlotUrl,
    )).toBe(true);
  });
});
