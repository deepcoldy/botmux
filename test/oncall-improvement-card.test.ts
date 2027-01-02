import { improvementCoverageGapReason } from '../src/services/oncall-improvement/coverage.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import { currentBotCliFailureMessages } from '../src/services/oncall-improvement/cli-diagnostics.js';
import { describe, expect, it } from 'vitest';
import {
  buildOncallImprovementCard,
  buildOncallImprovementEmptyCard,
  buildOncallImprovementFailureCard,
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
  const appliedWiki = { status: 'applied' as const, notes: [{ digest: 'd1', filename: 'f1.md', entity: 'order-service', title: 'Note title' }] };
  const text = (proposal: ImprovementProposal, english: boolean) => buildOncallImprovementCard(proposal, english);

  it('lists the wiki-only decision between edits-only and edits+wiki', () => {
    for (const [english, expected] of [
      [false, ['仅应用改动', '仅应用 Wiki 笔记', '应用改动和 Wiki 笔记', '忽略']],
      [true, ['Approve edits only', 'Approve wiki notes only', 'Approve edits + wiki notes', 'Reject']],
    ] as const) {
      const card = JSON.parse(text(mixed, english));
      const labels = card.elements.flatMap((el: { actions?: Array<{ text?: { content?: string } }> }) => el.actions ?? [])
        .map((button: { text?: { content?: string } }) => button.text?.content);
      expect(labels).toEqual(expected);
    }
  });

  it('hides unapplied edits and marks the state when only wiki notes were applied', () => {
    const proposal = { ...mixed, state: 'applied' as const, selected: [], includeWikiNotes: true, wikiInbox: appliedWiki };
    const zh = text(proposal, false);
    expect(zh).not.toContain('ROLERATIONALE');
    expect(zh).not.toContain('ROLEDIFF');
    expect(zh).toContain('NOTEBODY');
    expect(zh).toContain('仅应用了 Wiki 笔记（改动未应用）');
    expect(zh).toContain('共 0 项改动、1 条 Wiki 收件箱笔记。另有 1 项改动未应用。');
    const en = text(proposal, true);
    expect(en).not.toContain('ROLERATIONALE');
    expect(en).toContain('Wiki notes applied only (edits not applied)');
    expect(en).toContain('0 change(s) and 1 wiki inbox note(s). 1 change(s) were not applied.');
  });

  it('keeps selected edits visible and distinguishes edits-only, edits+wiki, and pure wiki-only applied states', () => {
    const editsOnly = text({
      ...mixed, state: 'applied', includeWikiNotes: false,
      wikiInbox: { status: 'skipped', notes: [], error: 'wiki_notes_not_included' },
    }, false);
    expect(editsOnly).toContain('ROLERATIONALE');
    expect(editsOnly).toContain('改动已应用（Wiki 笔记未写入）');
    expect(editsOnly).toContain('共 1 项改动、1 条 Wiki 收件箱笔记。');
    expect(editsOnly).not.toContain('另有');

    const both = text({ ...mixed, state: 'applied', selected: ['team-role'], includeWikiNotes: true, wikiInbox: appliedWiki }, true);
    expect(both).toContain('ROLERATIONALE');
    expect(both).toContain('Changes and wiki notes applied');
    expect(both).not.toContain('were not applied');

    const partial = text({ ...mixed, state: 'applied', selected: [], includeWikiNotes: true, wikiInbox: appliedWiki }, false);
    expect(partial).not.toContain('ROLERATIONALE');

    const pureWiki = text({ ...mixed, edits: [], state: 'applied', selected: [], includeWikiNotes: true, wikiInbox: appliedWiki }, false);
    expect(pureWiki).toContain('Wiki 笔记已应用');
    expect(pureWiki).not.toContain('改动未应用');
  });
});
