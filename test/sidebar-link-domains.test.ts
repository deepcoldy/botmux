import { afterEach, describe, expect, it } from 'vitest';
import {
  SIDEBAR_LINK_DOMAINS_MAX,
  matchesSidebarLinkDomain,
  normalizeSidebarLinkDomain,
  normalizeSidebarLinkDomains,
  parseSidebarLinkDomains,
  sidebarWebUrlAppLink,
  unwrapSidebarWebUrlAppLink,
} from '../src/im/lark/lark-hosts.js';
import {
  protectCardMarkdownUrls,
  unwrapSidebarAppLinksInMarkdown,
} from '../src/im/lark/card-markdown-urls.js';
import {
  buildBtwReplyCard,
  buildCanonicalFinalReplyCard,
  buildCardBodyElements,
  buildContextualReplyCard,
  buildMarkdownCard,
} from '../src/im/lark/md-card.js';
import { buildReportCard } from '../src/core/report-source-reply.js';
import { buildTurnReplyCard, replyCardPresentation } from '../src/im/lark/turn-reply-card.js';
import { extractCardContent } from '../src/im/lark/message-parser.js';
import { mergeDashboardConfig, readGlobalConfig, invalidateGlobalConfigCache } from '../src/global-config.js';
import { applySettingsWrite } from '../src/dashboard/settings-write-applier.js';

afterEach(() => {
  mergeDashboardConfig({ sidebarLinkDomains: undefined });
  invalidateGlobalConfigCache();
});

describe('sidebar link domain rules & AppLink helpers', () => {
  it('normalizes suffix and exact rules while rejecting invalid, bare TLD, and applink patterns', () => {
    expect(normalizeSidebarLinkDomain('*.Internal.Example')).toBe('.internal.example');
    expect(normalizeSidebarLinkDomain(' .internal.example ')).toBe('.internal.example');
    expect(normalizeSidebarLinkDomain('CODE.Example.com')).toBe('code.example.com');

    for (const bad of [
      '', '   ', '.com', '*.com', 'com', 'localhost',
      'https://code.example.com', 'code.example.com/pr/1', 'code.example.com:8443',
      'user@code.example.com', 'code..example.com', '-bad.example.com', 'bad.example.com.',
      'a.*.example.com', 'applink.feishu.cn', 'applink.larksuite.com',
      'applink.example.com', '.feishu.cn', '.larksuite.com',
    ]) {
      expect(normalizeSidebarLinkDomain(bad), `should reject ${JSON.stringify(bad)}`).toBeNull();
    }

    expect(parseSidebarLinkDomains(['*.internal.example', '.internal.example', 'CODE.example.com']))
      .toEqual(['.internal.example', 'code.example.com']);
    expect(parseSidebarLinkDomains([])).toEqual([]);
    expect(parseSidebarLinkDomains('code.example.com')).toBeNull();
    expect(parseSidebarLinkDomains(['code.example.com', '.com'])).toBeNull();

    const overLimit = Array.from({ length: SIDEBAR_LINK_DOMAINS_MAX + 1 }, (_, i) => `h${i}.example.com`);
    expect(parseSidebarLinkDomains(overLimit)).toBeNull();
    expect(normalizeSidebarLinkDomains([...overLimit, '.com', 'bad/path'])).toHaveLength(SIDEBAR_LINK_DOMAINS_MAX);
  });

  it('matches exact hosts and suffix rules without matching partial labels or applink hosts', () => {
    const domains = ['.internal.example', 'code.example.com'];
    expect(matchesSidebarLinkDomain('ci.internal.example', domains)).toBe(true);
    expect(matchesSidebarLinkDomain('a.b.internal.example', domains)).toBe(true);
    expect(matchesSidebarLinkDomain('internal.example', domains)).toBe(true);
    expect(matchesSidebarLinkDomain('code.example.com', domains)).toBe(true);

    expect(matchesSidebarLinkDomain('evilinternal.example', domains)).toBe(false);
    expect(matchesSidebarLinkDomain('sub.code.example.com', domains)).toBe(false);
    expect(matchesSidebarLinkDomain('applink.feishu.cn', domains)).toBe(false);
    expect(matchesSidebarLinkDomain('applink.larksuite.com', domains)).toBe(false);
  });

  it('builds brand-aware sidebar-semi AppLinks and round-trips special characters without double-encoding', () => {
    const raw = 'https://code.example.com/org/repo/pull/42?filter=a_b*c(1)&x=1%202#diff_1';
    const feishu = sidebarWebUrlAppLink(raw, 'feishu');
    const lark = sidebarWebUrlAppLink(raw, 'lark');

    expect(new URL(feishu).hostname).toBe('applink.feishu.cn');
    expect(new URL(lark).hostname).toBe('applink.larksuite.com');
    expect(feishu).not.toMatch(/[*()[\]{}\\|^\s<>"`]/);
    expect(unwrapSidebarWebUrlAppLink(feishu)).toBe(raw);
    expect(unwrapSidebarWebUrlAppLink(lark)).toBe(raw);

    // Non-sidebar AppLinks and unsafe inner URLs stay untouched.
    expect(unwrapSidebarWebUrlAppLink('https://applink.feishu.cn/client/web_url/open?mode=appCenter&url=https%3A%2F%2Fcode.example.com')).toBeUndefined();
    expect(unwrapSidebarWebUrlAppLink('https://applink.feishu.cn/client/chat/open?openChatId=oc_123')).toBeUndefined();
    expect(unwrapSidebarWebUrlAppLink('https://applink.feishu.cn/client/web_url/open?mode=sidebar-semi&url=javascript%3Aalert(1)')).toBeUndefined();
    expect(unwrapSidebarWebUrlAppLink('https://applink.feishu.cn/client/web_url/open?mode=sidebar-semi&url=https%3A%2F%2Fu%3Ap%40code.example.com%2F')).toBeUndefined();
  });
});

describe('protectCardMarkdownUrls & unwrapSidebarAppLinksInMarkdown', () => {
  const opts = { domains: ['.internal.example', 'code.example.com'] };

  it('rewrites matching explicit and bare URLs while preserving titles, non-matches, code, and images', () => {
    const specialUrl = 'https://code.example.com/org/repo/pull/7?q=a_(1)*2';
    const input = [
      `Review [PR #7](${specialUrl}) and bare https://ci.internal.example/jobs/99。`,
      'External https://example.org/plain and ![img](https://code.example.com/pic.png)',
      'Inline `https://code.example.com/inline` stays raw.',
      '```',
      'https://ci.internal.example/in-fence',
      '```',
    ].join('\n');

    const out = protectCardMarkdownUrls(input, opts);
    expect(out).toContain(`[PR #7](${sidebarWebUrlAppLink(specialUrl, 'feishu')})`);
    expect(out).toContain(`[ci.internal.example/…/99](${sidebarWebUrlAppLink('https://ci.internal.example/jobs/99', 'feishu')})。`);
    expect(out).toContain('External https://example.org/plain and ![img](https://code.example.com/pic.png)');
    expect(out).toContain('Inline `https://code.example.com/inline` stays raw.');
    expect(out).toContain('https://ci.internal.example/in-fence');
    // Strictly idempotent on repeated calls.
    expect(protectCardMarkdownUrls(out, opts)).toBe(out);
  });

  it('respects brand=lark and onlySidebar mode (used by CoT)', () => {
    const input = 'Check https://code.example.com/pr/1 and https://example.org/a_b';
    const out = protectCardMarkdownUrls(input, { domains: ['code.example.com'], brand: 'lark', onlySidebar: true });
    expect(out).toContain('https://applink.larksuite.com/client/web_url/open?');
    expect(out).toContain('and https://example.org/a_b');
  });

  it('unwraps mode=sidebar-semi AppLinks in Markdown while preserving code blocks and other AppLinks', () => {
    const wrapped = sidebarWebUrlAppLink('https://code.example.com/pr/42', 'feishu');
    const appCenter = 'https://applink.feishu.cn/client/web_url/open?mode=appCenter&url=https%3A%2F%2Fcode.example.com%2Fwb';
    const chatLink = 'https://applink.feishu.cn/client/chat/open?openChatId=oc_1';
    const input = [
      `See [PR #42](${wrapped}) and ${wrapped}`,
      `Keep [WB](${appCenter}) and ${chatLink}`,
      `Code \`${wrapped}\``,
      '```',
      wrapped,
      '```',
    ].join('\n');

    const out = unwrapSidebarAppLinksInMarkdown(input);
    expect(out).toContain('See [PR #42](https://code.example.com/pr/42) and https://code.example.com/pr/42');
    expect(out).toContain(`Keep [WB](${appCenter}) and ${chatLink}`);
    expect(out).toContain(`Code \`${wrapped}\``);
    expect(out).toContain(`\`\`\`\n${wrapped}\n\`\`\``);
  });
});

describe('card builders, inbound parser, and settings persistence', () => {
  it('rewrites reply cards & turn-reply cards live from global config and leaves output untouched when unset', () => {
    const md = 'See [PR](https://code.example.com/pr/9) and https://ci.internal.example/run/3';
    const before = JSON.stringify(buildCardBodyElements(md, process.cwd(), 'disabled'));
    expect(before).not.toContain('applink.feishu.cn');

    mergeDashboardConfig({ sidebarLinkDomains: ['.internal.example', 'code.example.com'] });
    const after = JSON.stringify(buildCardBodyElements(md, process.cwd(), 'disabled'));
    expect(after).toContain(sidebarWebUrlAppLink('https://code.example.com/pr/9', 'feishu'));
    expect(after).toContain(sidebarWebUrlAppLink('https://ci.internal.example/run/3', 'feishu'));

    const presentation = {
      ...replyCardPresentation({ brand: 'lark' }, 'oc_chat'),
      showProcess: true,
      showToolResults: false,
      canStop: false,
    };
    const turnCard = buildTurnReplyCard({
      version: 1,
      turnId: 't1',
      sessionId: 's1',
      larkAppId: 'cli_test',
      chatId: 'oc_chat',
      rootId: 'om_root',
      phase: 'working',
      progress: ['Checking https://code.example.com/pr/9'],
      activity: [{ kind: 'thinking', id: 'th1', text: 'Inspecting [PR](https://code.example.com/pr/9)' }],
      tools: [],
      updatedAtMs: Date.now(),
    }, presentation);
    expect(turnCard).toContain(sidebarWebUrlAppLink('https://code.example.com/pr/9', 'lark'));
  });

  it('uses the sending bot Lark brand in every daemon Markdown reply-card builder', () => {
    mergeDashboardConfig({ sidebarLinkDomains: ['code.example.com'] });
    const markdown = 'See [PR #9](https://code.example.com/pr/9)';
    const expected = sidebarWebUrlAppLink('https://code.example.com/pr/9', 'lark');
    const cards: Array<[string, string]> = [
      ['canonical final', buildCanonicalFinalReplyCard({ markdown, larkBrand: 'lark' })],
      ['canonical final with images', buildCanonicalFinalReplyCard({
        markdown, imageKeys: ['img_v3_fixture'], localHomeLinkMode: 'disabled', larkBrand: 'lark',
      })],
      ['contextual reply', buildContextualReplyCard({
        title: 'Reply', assistantLabel: 'CLI', assistantText: markdown, larkBrand: 'lark',
      })],
      ['btw reply', buildBtwReplyCard({ question: 'Q', answer: markdown, larkBrand: 'lark' })],
      ['markdown card', buildMarkdownCard(markdown, undefined, '', undefined, undefined, 'disabled', undefined, undefined, 'lark')],
      ['report card', buildReportCard(markdown, 'session-source', { brand: 'lark' })],
    ];
    for (const [name, card] of cards) {
      expect(card, name).toContain(expected);
      expect(card, name).not.toContain('applink.feishu.cn');
    }
  });

  it('unwraps sidebar-semi AppLinks when parsing inbound Format A and Format B cards', () => {
    const wrapped = sidebarWebUrlAppLink('https://code.example.com/pr/88', 'feishu');
    const appCenter = 'https://applink.feishu.cn/client/web_url/open?mode=appCenter&url=https%3A%2F%2Fcode.example.com%2Fwb';
    const formatB = JSON.stringify({
      schema: '2.0',
      body: {
        elements: [
          { tag: 'markdown', content: `Link [PR #88](${wrapped}) and \`${wrapped}\` and [WB](${appCenter})` },
        ],
      },
    });
    const textB = extractCardContent(formatB);
    expect(textB).toContain('[PR #88](https://code.example.com/pr/88)');
    expect(textB).toContain(`\`${wrapped}\``);
    expect(textB).toContain(`[WB](${appCenter})`);

    const formatA = JSON.stringify({
      elements: [[{ tag: 'a', text: 'PR #88', href: wrapped }]],
    });
    expect(extractCardContent(formatA)).toContain('PR #88(https://code.example.com/pr/88)');
  });

  it('validates, persists, and clears dashboard.sidebarLinkDomains via applySettingsWrite', async () => {
    const deps = {
      readGlobalConfig,
      mergeDashboardConfig,
      mergeMaintenanceConfig: () => ({}),
      parseMaintenancePatch: () => ({ ok: true as const, patch: {} }),
      isLocalDevInstall: () => false,
      resolveDashboardSettings: () => ({
        publicReadOnly: false,
        openTerminalInFeishu: false,
        sidebarLinkDomains: readGlobalConfig().dashboard?.sidebarLinkDomains ?? [],
        maintenance: {},
        localDevInstall: false,
      } as any),
    };

    const bad = await applySettingsWrite({ sidebarLinkDomains: ['.com'] }, deps);
    expect(bad).toEqual({ ok: false, error: 'invalid_sidebarLinkDomains' });

    const saved = await applySettingsWrite({ sidebarLinkDomains: ['*.Internal.Example', 'code.example.com'] }, deps);
    expect(saved.ok).toBe(true);
    expect(readGlobalConfig().dashboard?.sidebarLinkDomains).toEqual(['.internal.example', 'code.example.com']);

    const cleared = await applySettingsWrite({ sidebarLinkDomains: [] }, deps);
    expect(cleared.ok).toBe(true);
    expect(readGlobalConfig().dashboard?.sidebarLinkDomains).toBeUndefined();
  });
});
