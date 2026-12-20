import { describe, expect, it } from 'vitest';
import {
  BOT_MEMORY_PROPOSAL_ACTION,
  buildBotMemoryProposalCard,
  type BotMemoryCardChange,
  type BotMemoryCardProposal,
} from '../src/im/lark/bot-memory-card.js';

function makeChange(overrides: Partial<BotMemoryCardChange> = {}): BotMemoryCardChange {
  return {
    action: 'update',
    path: 'runbooks/deploy.md',
    category: 'runbook',
    title: 'Deploy checklist',
    summary: 'Add pre-flight database migration check before rollout.',
    diffPreview: '@@ -1,2 +1,3 @@\n # Deploy\n+Check pending migrations\n Run deploy',
    addedLines: 1,
    removedLines: 0,
    ...overrides,
  };
}

function makeProposal(overrides: Partial<BotMemoryCardProposal> = {}): BotMemoryCardProposal {
  return {
    id: 'prop_01',
    nonce: 'deadbeef01234567deadbeef01234567',
    status: 'pending',
    createdAt: '2026-12-19T12:00:00.000Z',
    processedInboxPaths: ['inbox/note-1.md'],
    processedTraceSessionIds: ['sess_1', 'sess_2', 'sess_3'],
    changes: [
      makeChange({ action: 'create', path: 'concepts/retry.md', title: 'Retry policy' }),
      makeChange({ action: 'update', path: 'runbooks/deploy.md', title: 'Deploy checklist' }),
      makeChange({ action: 'update', path: 'facts/ports.md', title: 'Service ports' }),
    ],
    ...overrides,
  };
}

interface CardButton {
  tag: string;
  type?: string;
  url?: string;
  text?: { tag: string; content: string };
  value?: Record<string, unknown>;
}

interface CardElement {
  tag: string;
  content?: string;
  text?: { tag: string; content: string };
  actions?: CardButton[];
}

interface ParsedCard {
  config: { wide_screen_mode: boolean };
  header: { template: string; title: { tag: string; content: string } };
  elements: CardElement[];
}

function parseCard(json: string): ParsedCard {
  return JSON.parse(json) as ParsedCard;
}

function allButtons(card: ParsedCard): CardButton[] {
  return card.elements.flatMap(el => el.actions ?? []);
}

function approvalButtons(card: ParsedCard): CardButton[] {
  return allButtons(card).filter(btn => btn.value?.action === BOT_MEMORY_PROPOSAL_ACTION);
}

describe('buildBotMemoryProposalCard', () => {
  it('renders pending card with approve, reject, and valid dashboard link in both locales', () => {
    const dashboardUrl = 'https://dashboard.example.test/#/bot-memory?bot=ops&proposal=prop_01';
    const proposal = makeProposal();

    for (const english of [false, true]) {
      const card = parseCard(buildBotMemoryProposalCard(proposal, {
        botName: 'OpsBot',
        english,
        dashboardUrl,
      }));

      expect(card.config.wide_screen_mode).toBe(true);
      expect(card.header.template).toBe('blue');
      expect(card.header.title).toEqual({
        tag: 'plain_text',
        content: english ? 'Memory update proposal · OpsBot' : '长期记忆更新提案 · OpsBot',
      });

      const overview = card.elements[0]?.content ?? '';
      expect(overview).toContain('1');
      expect(overview).toContain('2');
      expect(overview).toContain('3');
      if (english) {
        expect(overview).toContain('1 created · 2 updated');
        expect(overview).toContain('3 conversation(s), 1 inbox note(s)');
      } else {
        expect(overview).toContain('新增 1 篇 · 更新 2 篇');
        expect(overview).toContain('3 段对话、1 条便签');
      }

      const buttons = allButtons(card);
      expect(buttons).toHaveLength(3);
      expect(buttons[0]).toEqual({
        tag: 'button',
        type: 'primary',
        text: { tag: 'plain_text', content: english ? 'Approve & apply' : '确认写入' },
        value: {
          action: BOT_MEMORY_PROPOSAL_ACTION,
          decision: 'approve',
          proposalId: proposal.id,
          nonce: proposal.nonce,
        },
      });
      expect(buttons[1]).toEqual({
        tag: 'button',
        type: 'default',
        text: { tag: 'plain_text', content: english ? 'Reject' : '忽略本次' },
        value: {
          action: BOT_MEMORY_PROPOSAL_ACTION,
          decision: 'reject',
          proposalId: proposal.id,
          nonce: proposal.nonce,
        },
      });
      expect(buttons[2]).toEqual({
        tag: 'button',
        type: 'default',
        url: dashboardUrl,
        text: { tag: 'plain_text', content: english ? 'View full diff' : '查看完整对比' },
      });
      expect(buttons[2]?.value).toBeUndefined();
    }
  });

  it('renders applied status with green header, optional short commit SHA, and no approval buttons', () => {
    for (const english of [false, true]) {
      const withSha = parseCard(buildBotMemoryProposalCard(
        makeProposal({ status: 'applied', commitSha: 'abcdef1234567890' }),
        { botName: 'OpsBot', english, dashboardUrl: 'https://dashboard.example.test/memory' },
      ));
      expect(withSha.header.template).toBe('green');
      expect(approvalButtons(withSha)).toEqual([]);
      expect(allButtons(withSha)).toEqual([]);
      const footerWithSha = withSha.elements.at(-1)?.text?.content ?? '';
      expect(footerWithSha).toContain('abcdef1');
      expect(footerWithSha).not.toContain('abcdef1234567890');
      expect(footerWithSha).toContain('✅');

      const withoutSha = parseCard(buildBotMemoryProposalCard(
        makeProposal({ status: 'applied', commitSha: null }),
        { botName: 'OpsBot', english },
      ));
      expect(withoutSha.header.template).toBe('green');
      expect(approvalButtons(withoutSha)).toEqual([]);
      const footerWithoutSha = withoutSha.elements.at(-1)?.text?.content ?? '';
      expect(footerWithoutSha).toContain('✅');
      expect(footerWithoutSha).not.toContain('undefined');
    }
  });

  it('renders rejected status with grey header and no approval buttons', () => {
    for (const english of [false, true]) {
      const card = parseCard(buildBotMemoryProposalCard(
        makeProposal({ status: 'rejected' }),
        { botName: 'OpsBot', english, dashboardUrl: 'https://dashboard.example.test/memory' },
      ));
      expect(card.header.template).toBe('grey');
      expect(approvalButtons(card)).toEqual([]);
      expect(allButtons(card)).toEqual([]);
      const footer = card.elements.at(-1)?.text?.content ?? '';
      expect(footer).toBeTruthy();
      if (english) {
        expect(footer.toLowerCase()).toContain('rejected');
      } else {
        expect(footer).toContain('已忽略');
      }
    }
  });

  it('renders conflict status with orange header, conflict paths, optional link, and no approval buttons', () => {
    const dashboardUrl = 'http://127.0.0.1:7891/#/bot-memory';
    for (const english of [false, true]) {
      const card = parseCard(buildBotMemoryProposalCard(
        makeProposal({
          status: 'conflict',
          conflictPaths: ['runbooks/deploy.md', 'facts/ports.md'],
        }),
        { botName: 'OpsBot', english, dashboardUrl },
      ));
      expect(card.header.template).toBe('orange');
      expect(approvalButtons(card)).toEqual([]);
      expect(allButtons(card)).toEqual([expect.objectContaining({
        tag: 'button',
        url: dashboardUrl,
      })]);
      const texts = card.elements.map(el => el.text?.content ?? '').join('\n');
      expect(texts).toContain('⚠️');
      expect(texts).toContain('runbooks/deploy.md');
      expect(texts).toContain('facts/ports.md');

      const withoutLink = parseCard(buildBotMemoryProposalCard(
        makeProposal({ status: 'conflict', conflictPaths: [] }),
        { botName: 'OpsBot', english },
      ));
      expect(allButtons(withoutLink)).toEqual([]);
    }
  });

  it('caps visible changes at 6 and shows an overflow notice for additional changes', () => {
    const sixChanges = Array.from({ length: 6 }, (_, i) =>
      makeChange({ path: `notes/p${i + 1}.md`, title: `Page ${i + 1}` }));
    const cardSix = parseCard(buildBotMemoryProposalCard(
      makeProposal({ changes: sixChanges }),
      { botName: 'OpsBot', english: false },
    ));
    const markdownSix = cardSix.elements.filter(el => el.tag === 'markdown');
    // 1 overview + 6 change blocks
    expect(markdownSix).toHaveLength(7);
    expect(cardSix.elements.some(el => el.tag === 'div' && (el.text?.content ?? '').includes('另有'))).toBe(false);

    const nineChanges = Array.from({ length: 9 }, (_, i) =>
      makeChange({ path: `notes/p${i + 1}.md`, title: `Page ${i + 1}` }));
    for (const english of [false, true]) {
      const cardNine = parseCard(buildBotMemoryProposalCard(
        makeProposal({ changes: nineChanges }),
        { botName: 'OpsBot', english },
      ));
      const allText = cardNine.elements.map(el => el.content ?? el.text?.content ?? '').join('\n');
      expect(allText).toContain('Page 6');
      expect(allText).not.toContain('Page 7');
      expect(allText).toContain(english ? '3 more change(s)' : '另有 3 篇变更');
    }
  });

  it('truncates long summaries and diff previews and escapes markdown, tag, and backtick injection', () => {
    const longSummary = `${'S'.repeat(200)} TAIL_SUMMARY`;
    const longDiff = `${'+ line\n'.repeat(80)}TAIL_DIFF`;
    const evilChange = makeChange({
      category: 'ops<at id=all>',
      title: '**evil** [click](https://evil.test) <script>alert(1)</script>',
      path: 'a`b\n<at id=all>.md',
      summary: '<at id=all></at> **bold** [link](https://evil.test) ' + longSummary,
      diffPreview: '+ ok\n```\n[injected](https://evil.test)\n<at id=all></at>\n' + '`'.repeat(20) + '\n' + longDiff,
      addedLines: 4,
      removedLines: 2,
    });
    const card = parseCard(buildBotMemoryProposalCard(
      makeProposal({ changes: [evilChange] }),
      { botName: 'OpsBot', english: false },
    ));
    const changeMd = card.elements[1]?.content ?? '';

    // Raw HTML/Feishu tags must not survive unescaped anywhere in the change block
    expect(changeMd).not.toContain('<at id=all>');
    expect(changeMd).not.toContain('<script>');
    expect(changeMd).toContain('&lt;at id=all&gt;');

    // Summary markdown syntax must be escaped and truncated
    expect(changeMd).toContain('\\[link\\]\\(https://evil\\.test\\)');
    expect(changeMd).not.toContain('TAIL_SUMMARY');
    expect(changeMd).not.toContain('TAIL_DIFF');
    expect(changeMd).toContain('…');

    // Inline path must not break out of its code span or contain raw newlines
    const titleLine = changeMd.split('\n')[0] ?? '';
    expect(titleLine).toContain('``a`b &lt;at id=all&gt;.md``');
    expect(titleLine).toContain('(+4 / -2)');

    // Fenced code block must use a fence strictly longer than the longest backtick run inside
    // and cap extreme runs so card size stays bounded.
    const fenceIdx = changeMd.indexOf('\n\n');
    expect(fenceIdx).toBeGreaterThan(0);
    const fencedSection = changeMd.slice(fenceIdx + 2);
    const openingFence = fencedSection.split('\n')[0] ?? '';
    const closingFence = fencedSection.split('\n').at(-1) ?? '';
    expect(openingFence).toMatch(/^`{4,}$/);
    expect(closingFence).toBe(openingFence);
    const innerBody = fencedSection.split('\n').slice(1, -1).join('\n');
    const longestInnerRun = (innerBody.match(/`+/g) ?? []).reduce((m, r) => Math.max(m, r.length), 0);
    expect(openingFence.length).toBeGreaterThan(longestInnerRun);
    expect(openingFence.length).toBeLessThanOrEqual(9);
  });

  it('omits empty code fence when diffPreview is blank', () => {
    const card = parseCard(buildBotMemoryProposalCard(
      makeProposal({ changes: [makeChange({ diffPreview: '   \n  ' })] }),
      { botName: 'OpsBot', english: true },
    ));
    const changeMd = card.elements[1]?.content ?? '';
    expect(changeMd).not.toContain('```');
  });

  it('accepts only http/https dashboard URLs and drops unsafe or malformed ones', () => {
    const invalidUrls = [
      '',
      '   ',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'ftp://example.test/memory',
      'http://',
      'not-a-url',
    ];
    for (const url of invalidUrls) {
      const pendingCard = parseCard(buildBotMemoryProposalCard(
        makeProposal({ status: 'pending' }),
        { botName: 'OpsBot', english: false, dashboardUrl: url },
      ));
      expect(allButtons(pendingCard).some(b => 'url' in b)).toBe(false);

      const conflictCard = parseCard(buildBotMemoryProposalCard(
        makeProposal({ status: 'conflict' }),
        { botName: 'OpsBot', english: false, dashboardUrl: url },
      ));
      expect(allButtons(conflictCard)).toEqual([]);
    }

    for (const url of ['http://localhost:7891/#/memory', 'https://dash.example.test/memory']) {
      const pendingCard = parseCard(buildBotMemoryProposalCard(
        makeProposal({ status: 'pending' }),
        { botName: 'OpsBot', english: true, dashboardUrl: url },
      ));
      expect(allButtons(pendingCard).find(b => b.url)?.url).toBe(url);
    }
  });

  it('lists inbox notes to archive when a proposal has no formal page changes', () => {
    const card = parseCard(buildBotMemoryProposalCard(
      makeProposal({
        status: 'pending',
        changes: [],
        processedInboxPaths: ['inbox/dup-note.md'],
      }),
      { botName: 'OpsBot', english: false },
    ));
    const md = card.elements
      .filter(e => e.tag === 'markdown')
      .map(e => e.content ?? '')
      .join('\n');
    expect(md).toContain('inbox/dup-note.md');
    expect(allButtons(card)).toHaveLength(2);
  });
});
