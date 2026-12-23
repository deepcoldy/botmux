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
    expect(links[0]!.href).not.toMatch(/[*()[\]{}\\|^\s<>"`]/);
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
    expect(links[0]!.href).not.toMatch(/[*()[\]{}\\|^\s<>"`]/);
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
      expect(links[0]!.href).not.toMatch(/[*()[\]{}\\|^\s<>"`]/);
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
    expect(output).toContain('](http://[2001:db8::1]:8080/metrics?a_b=1)');
  });

  it('encodes Markdown-breaking chars absorbed into the authority and stays idempotent', () => {
    // Brackets/parens inside the authority region (no path slash yet) are
    // percent-encoded so the generated destination stays parseable. A trailing
    // unmatched opener at the very end of the candidate is trimmed as external
    // junk instead (covered by the R2 regression block below).
    const cases: Array<[string, string]> = [
      ['https://example.com(a_b)', '[link](https://example.com%28a_b%29)'],
      ['see https://example.com(a_b', 'see [link](https://example.com%28a_b)'],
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
    expect(ipv6).toContain('](http://[2001:db8::1]:8080/metrics?a_b=1)');
    expect(protectCardMarkdownUrls(ipv6)).toBe(ipv6);
  });

  it('stays correct and idempotent on long runs of unmatched brackets', () => {
    const input = `${'['.repeat(4000)} https://example.com/a_b ${']'.repeat(4000)}`;
    const output = protectCardMarkdownUrls(input);
    expect(protectCardMarkdownUrls(output)).toBe(output);
    expect(output.startsWith('['.repeat(4000))).toBe(true);
    expect(output).toContain('[example.com/…](https://example.com/a_b)');
    expect(parsedLinks(output)).toHaveLength(1);
  });

  it('does not double-encode already percent-encoded sequences', () => {
    const url = 'https://example.com/search?q=hello%20world&filter=a_b(1)';
    const output = protectCardMarkdownUrls(url);
    const links = parsedLinks(output);
    expect(links).toHaveLength(1);
    expect(links[0]!.label).toBe('example.com/search');
    expect(links[0]!.href).toBe('https://example.com/search?q=hello%20world&filter=a_b%281%29');
  });

  it('does not swallow matching emphasis wrappers around a bare URL', () => {
    const input = '**https://example.com/a_b** and ~~https://example.com/c_d~~';
    const output = protectCardMarkdownUrls(input);
    const links = parsedLinks(output);
    expect(links).toHaveLength(2);
    expect(decodeURIComponent(links[0]!.href)).toBe('https://example.com/a_b');
    expect(decodeURIComponent(links[1]!.href)).toBe('https://example.com/c_d');
    expect(output).toBe(
      '**[example.com/…](https://example.com/a_b)** and ~~[example.com/…](https://example.com/c_d)~~',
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

describe('protectCardMarkdownUrls: R2 review regressions (CHANGES_REQUESTED 6234308139)', () => {
  const r2md = new MarkdownIt({ html: false, linkify: false });

  function parsedTokens(text: string): Array<{ kind: 'link' | 'image'; href: string; label: string }> {
    const out: Array<{ kind: 'link' | 'image'; href: string; label: string }> = [];
    for (const token of r2md.parse(text, {})) {
      if (token.type !== 'inline' || !token.children) continue;
      let current: { kind: 'link' | 'image'; href: string; label: string } | null = null;
      for (const child of token.children as Token[]) {
        if (child.type === 'link_open') {
          current = { kind: 'link', href: child.attrGet('href') ?? '', label: '' };
        } else if (child.type === 'image_open') {
          current = { kind: 'image', href: child.attrGet('src') ?? child.attrGet('href') ?? '', label: '' };
        } else if ((child.type === 'link_close' || child.type === 'image_close') && current) {
          out.push(current);
          current = null;
        } else if (current && (child.type === 'text' || child.type === 'code_inline')) {
          current.label += child.content;
        }
      }
    }
    return out;
  }

  it('prefix-aware: a bang before a bare URL stays a literal bang plus a real link (not an image)', () => {
    const input = '!https://example.com/a_b';
    const output = protectCardMarkdownUrls(input);
    expect(output).toBe('\\![example.com/…](https://example.com/a_b)');
    expect(protectCardMarkdownUrls(output)).toBe(output);
    const tokens = parsedTokens(output);
    expect(tokens).toHaveLength(1);
    expect(tokens[0]!.kind).toBe('link');
    expect(tokens[0]!.href).toBe('https://example.com/a_b');
  });

  it('prefix-aware: odd/even backslash runs before a bare URL both yield a stable link', () => {
    const odd = protectCardMarkdownUrls('\\https://example.com/a_b');
    expect(odd).toBe('\\\\[example.com/…](https://example.com/a_b)');
    expect(protectCardMarkdownUrls(odd)).toBe(odd);
    expect(parsedTokens(odd)[0]?.kind).toBe('link');

    const even = protectCardMarkdownUrls('\\\\https://example.com/a_b');
    expect(protectCardMarkdownUrls(even)).toBe(even);
    expect(parsedTokens(even)[0]?.kind).toBe('link');
  });

  it('prefix-aware: backslash plus IPv6 URL stays one idempotent link without nesting', () => {
    const input = '\\http://[::1]/a_b';
    const output = protectCardMarkdownUrls(input);
    expect(output).toBe('\\\\[::1/…](http://[::1]/a_b)');
    expect(output).not.toContain(']([');
    expect(protectCardMarkdownUrls(output)).toBe(output);
    const tokens = parsedTokens(output);
    expect(tokens).toHaveLength(1);
    expect(tokens[0]!.kind).toBe('link');
    // The card markdown itself keeps the raw IPv6 literal brackets (the token
    // oracle's attr normalization may percent-encode them).
    expect(output).toContain('](http://[::1]/a_b)');
  });

  it('keeps a real HTTP link after a comma-separated bare URL instead of swallowing it', () => {
    const input = 'https://a.com/a,[y](https://b.com/a_b)';
    const output = protectCardMarkdownUrls(input);
    expect(output).toBe('https://a.com/a,[y](https://b.com/a_b)');
    expect(protectCardMarkdownUrls(output)).toBe(output);
    const links = parsedTokens(output).filter(token => token.kind === 'link');
    expect(links).toHaveLength(1);
    expect(links[0]!.label).toBe('y');
    expect(links[0]!.href).toBe('https://b.com/a_b');
    expect(output).toContain('https://a.com/a,');
  });

  it('does not claim a link spanning a blank line and still protects the real URL', () => {
    const input = '[foo\n\nbar](https://example.com/a_b)';
    const output = protectCardMarkdownUrls(input);
    expect(protectCardMarkdownUrls(output)).toBe(output);
    expect(output).toContain('[example.com/…](https://example.com/a_b)');
    expect(output).not.toContain('bar](https://example.com/a_b)');
    expect(parsedTokens(output).some(
      token => token.kind === 'link' && token.href === 'https://example.com/a_b',
    )).toBe(true);
  });

  it('does not let an unmatched backtick span cross an ATX heading boundary', () => {
    const input = '`open\n# head https://example.com/a_b\nclose`';
    const output = protectCardMarkdownUrls(input);
    expect(output).toContain('# head [example.com/…](https://example.com/a_b)');
    expect(protectCardMarkdownUrls(output)).toBe(output);
  });

  it('protects a bare URL on its own paragraph inside a fake cross-blank outer link', () => {
    const input = '[foo\n\nhttps://example.com/a_b\n\nbar](https://target.test/plain)';
    const output = protectCardMarkdownUrls(input);
    expect(output).toContain('\n[example.com/…](https://example.com/a_b)\n');
    expect(protectCardMarkdownUrls(output)).toBe(output);
  });

  it('preserves reference definitions inside blockquotes and lists and keeps the ref href correct', () => {
    const blockquote = '> [ref]: https://example.com/a_b\n\n> [label][ref]';
    const bqOutput = protectCardMarkdownUrls(blockquote);
    expect(bqOutput).toBe(blockquote);
    const bqTokens = parsedTokens(bqOutput);
    expect(bqTokens).toHaveLength(1);
    expect(bqTokens[0]!.label).toBe('label');
    expect(bqTokens[0]!.href).toBe('https://example.com/a_b');

    const list = '- [ref]: https://example.com/a_b\n\n- [label][ref]';
    const listOutput = protectCardMarkdownUrls(list);
    expect(listOutput).toBe(list);
    expect(parsedTokens(listOutput)[0]!.href).toBe('https://example.com/a_b');
  });

  it('does not rewrite a URL inside a wrapped reference-definition title line', () => {
    const input = '[ref]: https://example.com/plain\n  "title https://example.com/a_b"';
    expect(protectCardMarkdownUrls(input)).toBe(input);
  });

  it('percent-encodes Unicode whitespace as UTF-8 bytes so targets stay decodable', () => {
    const nbsp = protectCardMarkdownUrls('[x](https://example.com/a\u00a0b_c)');
    expect(nbsp).toBe('[x](https://example.com/a%C2%A0b_c)');
    const nbspHref = parsedTokens(nbsp)[0]!.href;
    expect(decodeURIComponent(nbspHref)).toBe('https://example.com/a\u00a0b_c');

    const enQuad = protectCardMarkdownUrls('[x](https://example.com/a\u2000b_c)');
    expect(enQuad).toContain('%E2%80%80');
    expect(() => decodeURIComponent(parsedTokens(enQuad)[0]!.href)).not.toThrow();
  });

  it('normalizes backslash path separators in http(s) destinations to slash and keeps targets valid', () => {
    const bare = protectCardMarkdownUrls('https://example.com\\foo_bar');
    expect(bare).toBe('[example.com/…](https://example.com/foo_bar)');
    const explicit = protectCardMarkdownUrls('[x](https://example.com\\foo_bar)');
    expect(explicit).toBe('[x](https://example.com/foo_bar)');
    for (const output of [bare, explicit]) {
      const href = parsedTokens(output)[0]!.href;
      expect(() => new URL(href)).not.toThrow();
      expect(decodeURIComponent(new URL(href).pathname)).toBe('/foo_bar');
      expect(protectCardMarkdownUrls(output)).toBe(output);
    }
  });

  it('trims trailing unmatched opening brackets as external junk without encoding them into the href', () => {
    expect(protectCardMarkdownUrls('https://example.com(')).toBe('https://example.com(');
    const trailed = protectCardMarkdownUrls('https://example.com/a_b[');
    expect(trailed).toContain('[example.com/…](https://example.com/a_b)');
    expect(trailed.endsWith('[')).toBe(true);
    expect(protectCardMarkdownUrls(trailed)).toBe(trailed);
  });

  it('handles long trailing-close and bracket-run shapes correctly and idempotently', () => {
    const closes = `https://example.com/a_b${')'.repeat(8000)}`;
    const closesOut = protectCardMarkdownUrls(closes);
    expect(protectCardMarkdownUrls(closesOut)).toBe(closesOut);
    expect(closesOut).toContain('[example.com/…](https://example.com/a_b)');

    const brackets = `<a>https://example.com/a_b${'['.repeat(8000)}`;
    const bracketsOut = protectCardMarkdownUrls(brackets);
    expect(protectCardMarkdownUrls(bracketsOut)).toBe(bracketsOut);
    expect(bracketsOut).toContain('[example.com/…](https://example.com/a_b)');
  }, 30_000);
});

describe('protectCardMarkdownUrls: R4 review regressions (CHANGES_REQUESTED 6234567951)', () => {
  const r4md = new MarkdownIt({ html: false, linkify: false });

  interface TokenInfo { kind: 'link' | 'image' | 'code'; href?: string; label?: string; content?: string }
  function tokensOf(text: string): TokenInfo[] {
    const out: TokenInfo[] = [];
    for (const token of r4md.parse(text, {})) {
      if (token.type !== 'inline' || !token.children) continue;
      let current: TokenInfo | null = null;
      for (const child of token.children as Token[]) {
        if (child.type === 'link_open') {
          current = { kind: 'link', href: child.attrGet('href') ?? '', label: '' };
        } else if (child.type === 'image_open') {
          current = { kind: 'image', href: child.attrGet('src') ?? child.attrGet('href') ?? '', label: '' };
        } else if (child.type === 'code_inline') {
          out.push({ kind: 'code', content: child.content });
        } else if ((child.type === 'link_close' || child.type === 'image_close') && current) {
          out.push(current);
          current = null;
        } else if (current && child.type === 'text') {
          current.label = (current.label ?? '') + child.content;
        }
      }
    }
    return out;
  }

  it('bundles an inner http link inside a bare URL fragment into one encoded link', () => {
    const input = 'https://example.com/a_b#[y](https://other.test/c_d)';
    const output = protectCardMarkdownUrls(input);
    expect(output).toBe('[example.com/…](https://example.com/a_b#%5By%5D%28https://other.test/c_d%29)');
    expect(protectCardMarkdownUrls(output)).toBe(output);
    const links = tokensOf(output).filter(t => t.kind === 'link');
    expect(links).toHaveLength(1);
    expect(decodeURIComponent(links[0]!.href ?? '')).toBe(input);
  });

  it('claims a relative link after a comma instead of swallowing it into the bare URL', () => {
    const input = 'https://a.com/a,[y](/a_b)';
    const output = protectCardMarkdownUrls(input);
    expect(output).toBe(input);
    expect(protectCardMarkdownUrls(output)).toBe(output);
    const links = tokensOf(output).filter(t => t.kind === 'link');
    expect(links).toHaveLength(1);
    expect(links[0]!.label).toBe('y');
    expect(links[0]!.href).toBe('/a_b');
  });

  it('preserves adjacent links where the second link label is itself a URL', () => {
    const input = '[x](https://a.com/plain)[https://b.com/a_b](relative)';
    const output = protectCardMarkdownUrls(input);
    expect(output).toBe(input);
    expect(protectCardMarkdownUrls(output)).toBe(output);
    const links = tokensOf(output).filter(t => t.kind === 'link');
    expect(links).toHaveLength(2);
    expect(links[0]).toMatchObject({ label: 'x', href: 'https://a.com/plain' });
    expect(links[1]).toMatchObject({ label: 'https://b.com/a_b', href: 'relative' });
  });

  it('reference definition continuation does not swallow the next blockquote line or list item', () => {
    const blockquote = '> [ref]: https://example.com/plain\n> https://example.com/a_b';
    const bqOut = protectCardMarkdownUrls(blockquote);
    expect(bqOut).toBe('> [ref]: https://example.com/plain\n> [example.com/…](https://example.com/a_b)');
    expect(protectCardMarkdownUrls(bqOut)).toBe(bqOut);

    const list = '- [ref]: https://example.com/plain\n- https://example.com/a_b';
    const listOut = protectCardMarkdownUrls(list);
    expect(listOut).toBe('- [ref]: https://example.com/plain\n- [example.com/…](https://example.com/a_b)');
    expect(protectCardMarkdownUrls(listOut)).toBe(listOut);
  });

  it('keeps a legitimate code span in a later block despite an unclosed tick in an earlier block', () => {
    const input = '`unclosed\n# head\n`https://example.com/a_b`';
    const output = protectCardMarkdownUrls(input);
    expect(output).toBe(input);
    expect(protectCardMarkdownUrls(output)).toBe(output);
    expect(tokensOf(output).some(t => t.kind === 'code' && t.content === 'https://example.com/a_b')).toBe(true);
  });

  it('stays correct and idempotent on many separated paragraph links and container definitions', () => {
    const paragraphs = Array.from({ length: 2000 }, (_, i) => `[x${i}](https://example.com/a_b${i})`).join('\n\n');
    const paraOut = protectCardMarkdownUrls(paragraphs);
    expect(protectCardMarkdownUrls(paraOut)).toBe(paraOut);
    expect(paraOut).toContain('https://example.com/a_b0)');
    expect(paraOut).toContain('https://example.com/a_b1999)');

    const defs = Array.from({ length: 2000 }, (_, i) => `> [r${i}]: https://example.com/a_b${i}`).join('\n');
    const defsOut = protectCardMarkdownUrls(defs);
    expect(protectCardMarkdownUrls(defsOut)).toBe(defsOut);
    expect(defsOut).toContain('> [r0]: https://example.com/a_b0');
    expect(defsOut).toContain('> [r1999]: https://example.com/a_b1999');
  }, 30_000);
});

describe('protectCardMarkdownUrls: active-token boundaries and parser-owned reference ranges', () => {
  function referencesOf(text: string) {
    const env: { references?: Record<string, { href: string; title: string }> } = {};
    md.parse(text, env);
    return env.references;
  }

  it('keeps independent absolute and relative links after a query-bearing bare URL', () => {
    const absolute = 'https://a.com/a?x=1,[y](https://b.com/c_d)';
    const absoluteOut = protectCardMarkdownUrls(absolute);
    expect(absoluteOut).toBe('https://a.com/a?x=1,[y](https://b.com/c_d)');
    expect(protectCardMarkdownUrls(absoluteOut)).toBe(absoluteOut);
    expect(parsedLinks(absoluteOut).map(link => [link.label, link.href])).toEqual([
      ['y', 'https://b.com/c_d'],
    ]);

    const relative = 'https://a.com/a?x=1,[y](/a_b)';
    expect(protectCardMarkdownUrls(relative)).toBe(relative);
    expect(parsedLinks(relative).map(link => [link.label, link.href])).toEqual([['y', '/a_b']]);
  });

  it('bundles path and consecutive fragment expressions into the active bare URL', () => {
    for (const input of [
      'https://example.com/a_b/[y](z)',
      'https://example.com/a_b#[y](https://other.test/c_d)[z](rel)',
    ]) {
      const output = protectCardMarkdownUrls(input);
      const links = parsedLinks(output);
      expect(links).toHaveLength(1);
      expect(decodeURIComponent(links[0]!.href)).toBe(input);
      expect(protectCardMarkdownUrls(output)).toBe(output);
    }
  });

  it('preserves parser-valid unindented and nested reference continuations', () => {
    for (const input of [
      '[ref]: https://example.com/plain\n"title https://example.com/a_b"',
      '[ref]:\nhttps://example.com/a_b',
      '> [ref]: https://example.com/plain\n> "title https://example.com/a_b"',
      '> [ref]:\n> https://example.com/a_b\n\n> [label][ref]',
      '> > [ref]: https://example.com/plain\n> > "title https://example.com/a_b"',
      '- [ref]: https://example.com/plain\n  "title https://example.com/a_b"',
    ]) {
      const before = referencesOf(input);
      expect(before).toBeDefined();
      const output = protectCardMarkdownUrls(input);
      expect(output).toBe(input);
      expect(referencesOf(output)).toEqual(before);
      expect(protectCardMarkdownUrls(output)).toBe(output);
    }
  });

  it('ends a reference definition before an independent indented paragraph', () => {
    for (const input of [
      '[ref]: https://example.com/plain\n  "title"\n  https://example.com/a_b',
      '[ref]:\n  https://example.com/plain\n  https://example.com/a_b',
    ]) {
      const before = referencesOf(input);
      const output = protectCardMarkdownUrls(input);
      expect(output.endsWith('[example.com/…](https://example.com/a_b)')).toBe(true);
      expect(referencesOf(output)).toEqual(before);
      expect(protectCardMarkdownUrls(output)).toBe(output);
    }
  });

  it('preserves a visible reference use immediately after its definition', () => {
    const input = '[ref]: https://example.com/a_b\n[label][ref]';
    const output = protectCardMarkdownUrls(input);
    expect(output).toBe(input);
    expect(referencesOf(output)).toEqual(referencesOf(input));
    expect(parsedLinks(output).map(link => [link.label, link.href])).toEqual([
      ['label', 'https://example.com/a_b'],
    ]);
  });

  it('keeps a long active token as one link without rescanning growing prefixes', () => {
    const input = 'https://example.com/a_b' + '[x](y)'.repeat(20_000);
    const output = protectCardMarkdownUrls(input);
    const links = parsedLinks(output);
    expect(links).toHaveLength(1);
    expect(decodeURIComponent(links[0]!.href)).toBe(input);
    expect(protectCardMarkdownUrls(output)).toBe(output);
  }, 10_000);
});

describe('protectCardMarkdownUrls: Issue #4989 keeps RFC 3986 unreserved _ and ~ raw in targets', () => {
  // Real shape from the issue report: a code-hosting blob URL with several
  // underscored path segments and a line anchor. Encoding `_` as `%5F` made
  // hosts that do not reverse that encoding return 404.
  const codePlatformUrl = 'https://git.example.com/org/repo_idl/blob/0123456789abcdef0123456789abcdef01234567/pb_idl/common/promotion.proto#L153';

  it('wraps a multi-underscore bare code-platform URL in a short link with the raw target', () => {
    const output = protectCardMarkdownUrls(`详见 ${codePlatformUrl} 第 153 行`);
    expect(output).not.toContain('%5F');
    expect(output).not.toContain('%7E');
    expect(output).toContain(`[git.example.com/…/promotion.proto](${codePlatformUrl})`);

    const links = parsedLinks(output);
    expect(links).toHaveLength(1);
    expect(links[0]!.href).toBe(codePlatformUrl);
    expect(links[0]!.label).toBe('git.example.com/…/promotion.proto');
    expect(links[0]!.label).not.toMatch(/[\\`*_~[\](){}<>|]/);
    expect(links[0]!.hasEm).toBe(false);
    expect(hasAnyEmphasis(output)).toBe(false);
    // Strict idempotency on the wrapped form.
    expect(protectCardMarkdownUrls(output)).toBe(output);
  });

  it('leaves an explicit [title](url) whose only special chars are _ untouched', () => {
    const input = `[promotion.proto](${codePlatformUrl})`;
    const output = protectCardMarkdownUrls(input);
    expect(output).toBe(input);
    expect(output).not.toContain('%5F');
    expect(parsedLinks(output)[0]!.href).toBe(codePlatformUrl);
    expect(protectCardMarkdownUrls(output)).toBe(output);
  });

  it('keeps _ raw in query/fragment and ~ raw in paths for both bare and explicit links', () => {
    const urls = [
      'https://example.com/path/to/~user/page?a_b=1&c_d=2#frag_e',
      'https://example.com/users/~alice/doc~v2',
      'https://example.com/repo_idl/pb_idl/file_name.go?x=1#section_2',
    ];
    for (const url of urls) {
      const bare = protectCardMarkdownUrls(`see ${url}`);
      expect(bare).not.toMatch(/%5F|%7E/i);
      expect(bare).toContain(`](${url})`);
      expect(parsedLinks(bare)[0]!.href).toBe(url);
      expect(protectCardMarkdownUrls(bare)).toBe(bare);

      const explicitInput = `[doc](${url})`;
      const explicit = protectCardMarkdownUrls(explicitInput);
      expect(explicit).toBe(explicitInput);
      expect(explicit).not.toMatch(/%5F|%7E/i);
      expect(parsedLinks(explicit)[0]!.href).toBe(url);
      expect(protectCardMarkdownUrls(explicit)).toBe(explicit);
    }
  });

  it('still encodes genuinely link-breaking characters beside raw _ and ~', () => {
    // The fix must not disable encoding of the characters #4813 exists for.
    const explicit = protectCardMarkdownUrls('[x](https://example.com/a_b~c*d(e)f)');
    expect(explicit).toBe('[x](https://example.com/a_b~c%2Ad%28e%29f)');
    expect(protectCardMarkdownUrls(explicit)).toBe(explicit);

    const bare = protectCardMarkdownUrls('https://example.com/a_b~c*d(e)');
    expect(bare).toContain('](https://example.com/a_b~c%2Ad%28e%29)');
    expect(bare).not.toContain('%5F');
    expect(protectCardMarkdownUrls(bare)).toBe(bare);
    const links = parsedLinks(bare);
    expect(links).toHaveLength(1);
    expect(decodeURIComponent(links[0]!.href)).toBe('https://example.com/a_b~c*d(e)');
  });

  it('leaves pre-existing percent-encoded %5F sequences as-is without double processing', () => {
    const input = '[x](https://example.com/repo%5Fidl/file)';
    expect(protectCardMarkdownUrls(input)).toBe(input);
  });
});
