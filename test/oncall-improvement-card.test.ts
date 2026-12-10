import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import { currentBotCliFailureMessages } from '../src/services/oncall-improvement/cli-diagnostics.js';
import { describe, expect, it } from 'vitest';
import { buildOncallImprovementFailureCard } from '../src/im/lark/oncall-improvement-card.js';

it('sends isolated analyzer failures with a settings link and no configuration action', () => {
  const dashboardUrl = 'https://dashboard.example.test/#/bot-defaults?bot=cli_fixture&section=oncall-self-improve';
  const card = JSON.parse(buildOncallImprovementFailureCard('isolated_cli_unsupported', false, dashboardUrl));
  const actions = card.elements.flatMap((entry: { actions?: unknown[] }) => entry.actions ?? []);
  expect(actions).toEqual([expect.objectContaining({ url: dashboardUrl })]);
  expect(actions[0].value).toBeUndefined();
  const withoutLink = JSON.parse(buildOncallImprovementFailureCard('isolated_cli_unsupported', false));
  expect(withoutLink.elements.some((entry: { tag: string }) => entry.tag === 'action')).toBe(false);
});

it('uses the known reason for a manual failure and links to progress', () => {
  const url = 'https://dashboard.example.test/#/bot-defaults?bot=cli_fixture&section=oncall-self-improve';
  for (const english of [false, true]) {
    const error = 'isolated_cli_unavailable';
    const scheduled = JSON.parse(buildOncallImprovementFailureCard(error, english, url));
    const manual = JSON.parse(buildOncallImprovementFailureCard(error, english, url, 'manual'));
    const reason = manual.elements[0].content;
    expect(scheduled.elements[0].content.split('\n\n')[0]).toBe(reason);
    expect(reason).not.toContain(error);
    expect(manual.elements[1].actions).toEqual([expect.objectContaining({
      url, text: { tag: 'plain_text', content: english ? 'View progress' : '看进展' },
    })]);
    const unknown = JSON.parse(buildOncallImprovementFailureCard('model_request_failed', english, url, 'manual'));
    expect(unknown.elements[0].content).toContain('model_request_failed');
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
