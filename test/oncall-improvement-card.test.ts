import { improvementCoverageGapReason } from '../src/services/oncall-improvement/coverage.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import { currentBotCliFailureMessages } from '../src/services/oncall-improvement/cli-diagnostics.js';
import { describe, expect, it } from 'vitest';
import {
  buildOncallImprovementCard,
  buildOncallImprovementEmptyCard,
  buildOncallImprovementFailureCard,
  ONCALL_IMPROVEMENT_ACTION,
} from '../src/im/lark/oncall-improvement-card.js';
import type { ImprovementProposal } from '../src/services/oncall-improvement/store.js';

it('sends isolated analyzer failures with a settings link and no configuration action', () => {
  const dashboardUrl = 'https://dashboard.example.test/#/bot-defaults?bot=cli_fixture&section=oncall-self-improve';
  const card = JSON.parse(buildOncallImprovementFailureCard('isolated_cli_unsupported', false, dashboardUrl));
  const actions = card.elements.flatMap((entry: { actions?: unknown[] }) => entry.actions ?? []);
  expect(actions).toEqual([expect.objectContaining({ url: dashboardUrl })]);
  expect(actions[0].value).toBeUndefined();
  const withoutLink = JSON.parse(buildOncallImprovementFailureCard('isolated_cli_unsupported', false));
  expect(withoutLink.elements.some((entry: { tag: string }) => entry.tag === 'action')).toBe(false);
});

it('shows a concrete model failure reason and links to progress in both locales', () => {
  const url = 'https://dashboard.example.test/#/bot-defaults?bot=cli_fixture&section=oncall-self-improve';
  for (const english of [false, true]) {
    const failed = JSON.parse(buildOncallImprovementFailureCard('model_request_failed', english, url));
    const fallback = JSON.parse(buildOncallImprovementFailureCard('fixture_error', english, url));
    expect(failed.elements[0].content).not.toEqual(fallback.elements[0].content);
    expect(failed.elements[1].actions).toEqual([expect.objectContaining({
      url, text: { tag: 'plain_text', content: english ? 'View progress' : '看进展' },
    })]);
  }
});

it.each(['zh', 'en'] as const)('uses the same localized causes in Dashboard and scheduled failure cards (%s)', locale => {
  const t = createDashboardTranslator(locale);
  for (const code of Object.keys(currentBotCliFailureMessages)) {
    const key = `botDefaults.oncallImproveRunError.${code}`;
    const reason = t(key);
    expect(reason).not.toBe(key);
    const card = JSON.parse(buildOncallImprovementFailureCard(code, locale === 'en'));
    expect(card.elements[0].content.split('\n\n')[0]).toBe(reason);
  }
});

it('reports group coverage in an empty result, with a bounded card and full details link', () => {
  const url = 'https://dashboard.example.test/progress';
  const huge = Array.from({ length: 500 }, (_, i) => ({ chatId: `oc_chat_${i}`, name: '🧪"\\'.repeat(80), reason: 'not_selected' }));
  const content = buildOncallImprovementEmptyCard({
    chatsRead: 12, expansionDirectory: { active: 512, shown: 511, selected: 11, picked: 28 },
    chatsSkipped: [{ chatId: 'oc_limited', name: '工单协作', reason: 'evidence_budget' },
      { chatId: 'oc_over_cap', reason: 'expansion_selection_limit' }, ...huge],
    sessionsRead: 1, sessionsSkipped: 0, truncated: true,
  }, false, url);
  expect(Buffer.byteLength(JSON.stringify({ content }))).toBeLessThan(30_000);
  const card = JSON.parse(content);
  expect(card.elements[0].content).toContain('12');
  expect(card.elements[0].content).toContain('512');
  expect(card.elements[0].content).toContain('28');
  expect(card.elements[0].content).toContain('11');
  const cappedGroup = card.elements[1].text.content.split('\n').find((line: string) => line.includes('oc_over_cap'));
  expect(cappedGroup).toContain(improvementCoverageGapReason('expansion_selection_limit', false));
  expect(card.elements[0].content).toContain('截断');
  expect(card.elements[1].text.content).toContain('工单协作（oc_limited）');
  expect(card.elements[1].text.content).toContain('证据超出模型输入预算');
  expect(card.elements[1].text.content).toContain('另有');
  expect(card.elements[2].actions[0].url).toBe(url);
});

describe('droppedEditsSummary', () => {
  it('names each left-out file with a readable reason', async () => {
    const { droppedEditsSummary } = await import('../src/im/lark/oncall-improvement-card.js');
    expect(droppedEditsSummary(undefined, false)).toBeUndefined();
    const text = droppedEditsSummary([{ targetId: 'skill-a', reason: 'unsafe_analyzer_edit' }, { targetId: 'skill-b', reason: 'future_code' }], false)!;
    expect(text.split('\n')).toHaveLength(3);
    expect(text).toContain('skill-a');
    expect(text).toContain('future_code');
  });

  it('uses the localized reason for an invalid role injection mode', async () => {
    const { droppedEditsSummary } = await import('../src/im/lark/oncall-improvement-card.js');
    const dropped = [{ targetId: 'team-role', reason: 'invalid_inject_mode' }];
    for (const english of [false, true]) {
      const text = droppedEditsSummary(dropped, english);
      expect(text).toContain('team-role');
      expect(text).not.toContain('invalid_inject_mode');
    }
  });
});

describe('buildOncallImprovementStartedCard', () => {
  it('is a card with a progress button only when there is a link', async () => {
    const { buildOncallImprovementStartedCard } = await import('../src/im/lark/oncall-improvement-card.js');
    const url = 'http://10.0.0.1:7891/#/bot-defaults?bot=cli_x&section=oncall-self-improve';
    const card = JSON.parse(buildOncallImprovementStartedCard(false, url));
    expect(card.header.title.content).toBeTruthy();
    expect(card.elements.flatMap((el: { actions?: Array<{ url?: string }> }) => el.actions ?? []).map((a: { url?: string }) => a.url)).toEqual([url]);
    const bare = JSON.parse(buildOncallImprovementStartedCard(false));
    expect(bare.elements.some((el: { tag: string }) => el.tag === 'action')).toBe(false);
  });
});

describe('mixed proposal terminal states', () => {
  const mixed = {
    id: 'prop-mixed', version: 'v1', nonce: 'n1', epoch: 1, owner: 'ou_owner', createdAt: 1,
    state: 'pending',
    coverage: { chatsRead: 1, chatsSkipped: [], sessionsRead: 1, sessionsSkipped: 0, truncated: false },
    evidence: [],
    notification: { state: 'sent', messageId: 'om_card' },
    edits: [{
      targetId: 'team-role',
      target: { kind: 'role', oldRole: 'old', oldMode: 'every', newMode: 'every' },
      content: 'new role', rationale: 'ROLERATIONALE', diff: 'ROLEDIFF', evidenceIds: [],
    }],
    wikiNotes: [{
      entity: 'order-service', title: 'Note title', kind: 'decision',
      body: 'NOTEBODY', confidence: 'high', evidenceIds: [],
    }],
  } as unknown as ImprovementProposal;
  const appliedNote = { digest: 'd1', filename: 'f1.md', entity: 'order-service', title: 'Note title' };
  const appliedWiki = { status: 'applied' as const, notes: [appliedNote] };
  const partialWiki = { status: 'partial' as const, notes: [appliedNote], error: 'wiki_inbox_write_failed' };
  const pendingWiki = { status: 'pending' as const, notes: [] };
  const skippedWiki = { status: 'skipped' as const, notes: [], error: 'wiki_notes_not_included' };
  type Card = { elements: Array<{ tag: string; content?: string; text?: { content?: string }; actions?: Array<{ value?: Record<string, unknown> }> }> };
  const parse = (proposal: ImprovementProposal, english: boolean): Card => JSON.parse(buildOncallImprovementCard(proposal, english));
  const decisionButtons = (card: Card) => card.elements.flatMap(el => el.actions ?? [])
    .filter(button => button.value?.action === ONCALL_IMPROVEMENT_ACTION)
    .map(button => button.value!);
  const stateLabel = (card: Card) => card.elements.at(-1)?.text?.content ?? '';
  const statusLine = (card: Card) => card.elements.at(-2)?.text?.content ?? '';

  it('exposes the wiki-only decision between edits-only and edits+wiki as action payloads', () => {
    for (const english of [false, true]) {
      const payloads = decisionButtons(parse(mixed, english)).map(value => ({
        decision: value.decision, includeWikiNotes: value.includeWikiNotes, selected: value.selected,
      }));
      expect(payloads).toEqual([
        { decision: 'approve', includeWikiNotes: undefined, selected: undefined },
        { decision: 'approve', includeWikiNotes: true, selected: [] },
        { decision: 'approve', includeWikiNotes: true, selected: undefined },
        { decision: 'reject', includeWikiNotes: undefined, selected: undefined },
      ]);
    }
  });

  it('filters terminal edit previews by selected and gives each outcome a distinct state label', () => {
    for (const english of [false, true]) {
      const wikiOnly = parse({ ...mixed, state: 'applied', selected: [], includeWikiNotes: true, wikiInbox: appliedWiki }, english);
      const editsOnly = parse({ ...mixed, state: 'applied', includeWikiNotes: false, wikiInbox: skippedWiki }, english);
      const both = parse({ ...mixed, state: 'applied', selected: ['team-role'], includeWikiNotes: true, wikiInbox: appliedWiki }, english);
      const pureWiki = parse({ ...mixed, edits: [], state: 'applied', selected: [], includeWikiNotes: true, wikiInbox: appliedWiki }, english);
      for (const card of [wikiOnly, editsOnly, both, pureWiki]) expect(decisionButtons(card)).toEqual([]);
      const wikiOnlyText = JSON.stringify(wikiOnly);
      expect(wikiOnlyText).not.toContain('ROLERATIONALE');
      expect(wikiOnlyText).not.toContain('ROLEDIFF');
      expect(wikiOnlyText).toContain('NOTEBODY');
      expect(JSON.stringify(editsOnly)).toContain('ROLERATIONALE');
      expect(JSON.stringify(both)).toContain('ROLERATIONALE');
      expect(JSON.stringify(pureWiki)).not.toContain('ROLERATIONALE');
      const labels = [wikiOnly, editsOnly, both, pureWiki].map(stateLabel);
      expect(labels.every(Boolean)).toBe(true);
      expect(new Set(labels).size).toBe(4);
    }
  });

  it('filters approved edit previews by the stored selection', () => {
    for (const english of [false, true]) {
      const wikiOnly = parse({ ...mixed, state: 'approved', selected: [], includeWikiNotes: true }, english);
      const wikiOnlyText = JSON.stringify(wikiOnly);
      expect(wikiOnlyText).not.toContain('ROLERATIONALE');
      expect(wikiOnlyText).not.toContain('ROLEDIFF');
      expect(wikiOnlyText).toContain('NOTEBODY');
      expect(stateLabel(wikiOnly)).toBeTruthy();
      const editsSelected = parse({ ...mixed, state: 'approved', selected: ['team-role'] }, english);
      expect(JSON.stringify(editsSelected)).toContain('ROLERATIONALE');
    }
  });

  it('filters rolled_back edit previews by selected', () => {
    const skillEdit = {
      targetId: 'skill-a', target: { kind: 'skill', path: '/tmp/skill-a/SKILL.md', oldSha256: 'a' },
      content: 'SKILLCONTENT', rationale: 'SKILLRATIONALE', diff: 'SKILLDIFF', evidenceIds: [],
    };
    const proposal = {
      ...mixed, state: 'rolled_back', selected: ['team-role'], edits: [...mixed.edits, skillEdit],
    } as unknown as ImprovementProposal;
    for (const english of [false, true]) {
      const text = JSON.stringify(parse(proposal, english));
      expect(text).toContain('ROLERATIONALE');
      expect(text).not.toContain('SKILLRATIONALE');
      expect(text).not.toContain('SKILLDIFF');
    }
  });

  it('omits the turn number when an evidence reference has no known turn index', () => {
    const evidence = [
      { id: 'ev-missing-turn', source: 'session' as const, at: 1, sessionId: 'sess-1' },
      { id: 'ev-known-turn', source: 'session' as const, at: 1, sessionId: 'sess-2', turnIndex: 1 },
    ];
    const proposal = {
      ...mixed, evidence, wikiNotes: [],
      edits: [{ ...mixed.edits[0], evidenceIds: ['ev-missing-turn', 'ev-known-turn'] }],
    } as unknown as ImprovementProposal;
    const card = parse(proposal, false);
    const content = card.elements.find(el => typeof el.content === 'string' && el.content.includes('ROLERATIONALE'))?.content ?? '';
    expect(content).toContain('sess\\-1');
    expect(content).not.toContain('#1');
    expect(content).toContain('sess\\-2');
    expect(content).toContain('#2');
  });

  it('distinguishes partial wiki writes from full success across mixed and pure wiki outcomes', () => {
    const notes = [mixed.wikiNotes![0], { ...mixed.wikiNotes![0], title: 'Second note', body: 'NOTEBODYTWO' }];
    const base = { ...mixed, wikiNotes: notes };
    const fullWiki = { status: 'applied' as const, notes: [appliedNote, { ...appliedNote, digest: 'd2', filename: 'f2.md', title: 'Second note' }] };
    const variants = [
      { edits: base.edits, selected: undefined },
      { edits: base.edits, selected: [] },
      { edits: [], selected: [] },
    ];
    for (const english of [false, true]) {
      for (const variant of variants) {
        const partial = parse({ ...base, ...variant, state: 'applied', includeWikiNotes: true, wikiInbox: partialWiki }, english);
        const full = parse({ ...base, ...variant, state: 'applied', includeWikiNotes: true, wikiInbox: fullWiki }, english);
        expect(stateLabel(partial)).not.toBe(stateLabel(full));
        expect(stateLabel(partial)).toContain('1/2');
        expect(statusLine(partial)).toContain('wiki_inbox_write_failed');
      }
    }
  });

  it('treats a pending wiki write as waiting instead of failed', () => {
    for (const english of [false, true]) {
      const pending = parse({ ...mixed, state: 'applied', includeWikiNotes: true, wikiInbox: pendingWiki }, english);
      const skipped = parse({ ...mixed, state: 'applied', includeWikiNotes: false, wikiInbox: skippedWiki }, english);
      const applied = parse({ ...mixed, state: 'applied', includeWikiNotes: true, wikiInbox: appliedWiki }, english);
      expect(stateLabel(pending)).not.toBe(stateLabel(skipped));
      expect(stateLabel(pending)).not.toBe(stateLabel(applied));
      expect(statusLine(pending)).toBeTruthy();
      expect(JSON.stringify(pending)).not.toContain('wiki_notes_not_included');
    }
    const pendingWikiOnly = parse({ ...mixed, state: 'applied', selected: [], includeWikiNotes: true, wikiInbox: pendingWiki }, false);
    const skippedWikiOnly = parse({ ...mixed, state: 'applied', selected: [], includeWikiNotes: false, wikiInbox: skippedWiki }, false);
    expect(stateLabel(pendingWikiOnly)).not.toBe(stateLabel(skippedWikiOnly));
  });

  it('shows an approved proposal as waiting to apply instead of closed', () => {
    for (const english of [false, true]) {
      const approved = parse({ ...mixed, state: 'approved' }, english);
      const rejected = parse({ ...mixed, state: 'rejected' }, english);
      const conflict = parse({ ...mixed, state: 'conflict' }, english);
      expect(decisionButtons(approved)).toEqual([]);
      expect(stateLabel(approved)).toBeTruthy();
      expect(stateLabel(approved)).not.toBe(stateLabel(rejected));
      expect(stateLabel(approved)).not.toBe(stateLabel(conflict));
    }
  });
});
