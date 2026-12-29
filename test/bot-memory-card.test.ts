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
  behaviors?: Array<{ type: string; value?: Record<string, unknown>; default_url?: string }>;
}

interface CardElement {
  tag: string;
  content?: string;
  text?: { tag: string; content: string };
  actions?: CardButton[];
  elements?: CardElement[];
  name?: string;
  initial_index?: number;
  options?: Array<{ value: string }>;
  behaviors?: CardButton['behaviors'];
}

interface ParsedCard {
  config: { width_mode: string };
  header: { template: string; title: { tag: string; content: string } };
  elements: CardElement[];
}

function parseCard(json: string): ParsedCard {
  const card = JSON.parse(json) as ParsedCard & { body?: { elements: CardElement[] } };
  card.elements ??= card.body?.elements ?? [];
  return card;
}

function allButtons(card: ParsedCard): CardButton[] {
  const collect = (elements: CardElement[]): CardButton[] => elements.flatMap((el) => [
    ...(el.tag === 'button' ? [el as CardButton] : []), ...(el.actions ?? []), ...collect(el.elements ?? []),
  ]);
  return collect(card.elements);
}

function approvalButtons(card: ParsedCard): CardButton[] {
  return allButtons(card).filter(btn => btn.value?.action === BOT_MEMORY_PROPOSAL_ACTION);
}

describe('buildBotMemoryProposalCard', () => {
  it('round11 offers ignore once for a note-only proposal instead of never-all', () => {
    const card = parseCard(buildBotMemoryProposalCard(makeProposal({ changes: [] }), { botName: 'Fictional', english: false }));
    const buttons = allButtons(card);
    expect(buttons.some(button => button.behaviors?.[0]?.value?.decision === 'never_all')).toBe(false);
    const ignore = buttons.find(button => button.behaviors?.[0]?.value?.decision === 'reject');
    expect(ignore?.text?.content).toBe('忽略本次');
  });
  it.each([false, true])('round10 renders two choices and a distinct never-all action (english=%s)', (english) => {
    const card = parseCard(buildBotMemoryProposalCard(makeProposal(), { botName: 'Fictional', english }));
    const form = card.elements.find(item => item.tag === 'form')!;
    const selects = form.elements!.filter(item => item.tag === 'select_static');
    expect(selects.every(item => item.initial_index === 1
      && item.options?.map(option => option.value).join(',') === 'write,never')).toBe(true);
    expect(JSON.stringify(card)).toContain(english ? "Don't remember" : '不记的内容以后不再提');
    const buttons = allButtons(card);
    expect(buttons.slice(0, 3).map(button => button.behaviors?.[0]?.value?.decision)).toEqual(['submit', 'approve', 'never_all']);
    expect(buttons[2]!.text!.content).toBe(english ? "Don't remember any" : '全部不记');
  });

  it('round10 preserves and locks an old skip choice when rendering a saved decision', () => {
    const card = parseCard(buildBotMemoryProposalCard(makeProposal({ submittedChoices: ['skip', 'never', 'write'] }),
      { botName: 'Fictional', english: false }));
    const form = card.elements.find(item => item.tag === 'form')!;
    const selects = form.elements!.filter(item => item.tag === 'select_static');
    expect(selects[0]!.options!.map(option => option.value)).toEqual(['skip']);
    expect(JSON.stringify(selects[0])).toContain('忽略本次');
    expect(selects.map(item => item.initial_index)).toEqual([1, 1, 1]);
    expect(allButtons(card).slice(1, 3).every(button => (button as CardButton & { disabled?: boolean }).disabled)).toBe(true);
  });

  it('round10 reports an all-never decision differently from a legacy rejection', () => {
    const never = buildBotMemoryProposalCard(makeProposal({ status: 'rejected', submittedChoices: ['never', 'never', 'never'] }),
      { botName: 'Fictional', english: false });
    const legacy = buildBotMemoryProposalCard(makeProposal({ status: 'rejected' }), { botName: 'Fictional', english: false });
    expect(never).toContain('已加入不记清单');
    expect(legacy).toContain('已忽略本次提案');
  });
  it.each(['pending', 'applied', 'rejected', 'conflict'] as const)('uses only card 2.0 components for %s', (status) => {
    const card = JSON.parse(buildBotMemoryProposalCard(makeProposal({ status }), {
      botName: 'Fictional Bot', english: false, dashboardUrl: 'https://dashboard.example.test/memory',
    }));
    expect(card.schema).toBe('2.0');
    expect(card.config.width_mode).toBeTruthy();
    expect(card.config.wide_screen_mode).toBeUndefined();
    expect(JSON.stringify(card.body)).not.toMatch(/"tag":"(?:action|note|div)"/);
    if (status === 'conflict') expect(card.body.elements.some((el: { tag: string }) => el.tag === 'button')).toBe(true);
  });
  it('renders pending card with approve, never-all, and valid dashboard link in both locales', () => {
    const dashboardUrl = 'https://dashboard.example.test/#/bot-memory?bot=ops&proposal=prop_01';
    const proposal = makeProposal();

    for (const english of [false, true]) {
      const card = parseCard(buildBotMemoryProposalCard(proposal, {
        botName: 'OpsBot',
        english,
        dashboardUrl,
      }));

      expect(card.config.width_mode).toBe('fill');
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

      const form = card.elements.find((item) => item.tag === 'form')!;
      const selects = form.elements!.filter((item) => item.tag === 'select_static');
      expect(selects.map((item) => item.name)).toEqual(['memory_choice_0', 'memory_choice_1', 'memory_choice_2']);
      expect(selects.every((item) => item.initial_index === 1
        && item.options?.map((option) => option.value).join(',') === 'write,never')).toBe(true);
      const buttons = allButtons(card);
      expect(buttons).toHaveLength(4);
      expect(buttons.slice(0, 3).map((button) => button.behaviors?.[0]?.value)).toEqual(
        ['submit', 'approve', 'never_all'].map((decision) => ({ action: BOT_MEMORY_PROPOSAL_ACTION,
          decision, proposalId: proposal.id, nonce: proposal.nonce })));
      expect(buttons[3]?.behaviors?.[0]).toEqual({ type: 'open_url', default_url: dashboardUrl });
    }
  });

  it('restores the selected choices using card 2.0 one-based indices', () => {
    const proposal = makeProposal({ submittedChoices: ['skip', 'never', 'write'] });
    const card = parseCard(buildBotMemoryProposalCard(proposal, { botName: 'Fictional Bot', english: false }));
    const form = card.elements.find((item) => item.tag === 'form')!;
    const selects = form.elements!.filter((item) => item.tag === 'select_static');
    expect(selects.map((item) => item.initial_index)).toEqual([1, 1, 1]);
    expect(selects.map((item) => item.options?.[0]?.value)).toEqual(['skip', 'never', 'write']);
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
      const footerWithSha = withSha.elements.at(-1)?.content ?? '';
      expect(footerWithSha).toContain('abcdef1');
      expect(footerWithSha).not.toContain('abcdef1234567890');
      expect(footerWithSha).toContain('✅');

      const withoutSha = parseCard(buildBotMemoryProposalCard(
        makeProposal({ status: 'applied', commitSha: null }),
        { botName: 'OpsBot', english },
      ));
      expect(withoutSha.header.template).toBe('green');
      expect(approvalButtons(withoutSha)).toEqual([]);
      const footerWithoutSha = withoutSha.elements.at(-1)?.content ?? '';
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
      const footer = card.elements.at(-1)?.content ?? '';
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
        behaviors: [{ type: 'open_url', default_url: dashboardUrl }],
      })]);
      const texts = card.elements.map(el => el.content ?? '').join('\n').replace(/\\\./g, '.');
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

  it('shows all 12 changes and their choices', () => {
    const changes = Array.from({ length: 12 }, (_, i) =>
      makeChange({ path: `notes/p${i + 1}.md`, title: `Page ${i + 1}` }));
    for (const english of [false, true]) {
      const card = parseCard(buildBotMemoryProposalCard(
        makeProposal({ changes }),
        { botName: 'OpsBot', english },
      ));
      const items = card.elements.find((el) => el.tag === 'form')!.elements!;
      expect(items.filter((item) => item.tag === 'select_static')).toHaveLength(12);
      for (const change of changes) expect(items.some((item) => item.content?.includes(change.title))).toBe(true);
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
    const changeMd = card.elements.find((el) => el.tag === 'form')!.elements![0]?.content ?? '';

    // Raw HTML/Feishu tags must not survive unescaped anywhere in the change block
    expect(changeMd).not.toContain('<at id=all>');
    expect(changeMd).not.toContain('<script>');
    expect(changeMd).toContain('&lt;script&gt;');

    // Summary markdown syntax must be escaped and truncated
    expect(changeMd).toContain('\\[link\\]\\(https://evil\\.test\\)');
    expect(changeMd).not.toContain('TAIL_SUMMARY');
    expect(changeMd).not.toContain('TAIL_DIFF');
    expect(changeMd).toContain('…');

    expect(changeMd).not.toContain('TAIL_DIFF');
  });

  it('omits empty code fence when diffPreview is blank', () => {
    const card = parseCard(buildBotMemoryProposalCard(
      makeProposal({ changes: [makeChange({ diffPreview: '   \n  ' })] }),
      { botName: 'OpsBot', english: true },
    ));
    const changeMd = card.elements.find((el) => el.tag === 'form')!.elements![0]?.content ?? '';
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
      expect(allButtons(pendingCard).some((b) => b.behaviors?.some((behavior) => behavior.type === 'open_url'))).toBe(false);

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
      expect(allButtons(pendingCard).find((b) => b.behaviors?.[0]?.type === 'open_url')?.behaviors?.[0]?.default_url).toBe(url);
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
