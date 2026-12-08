import { describe, expect, it } from 'vitest';
import { improvementWindow, normalizeOncallSelfImprovementConfig, requiredScopes } from '../src/services/oncall-improvement/policy.js';
import { botDefaultsPayload, sparseOverridesFromRawBotConfig } from '../src/dashboard/bot-payload.js';
import { BOT_DEFAULTS_SECTIONS, botModifiedSectionIds, type BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';

const settings = { enabled: true, time: '02:30', timezone: 'America/New_York', teamRole: true, skillPaths: [] };
const windowAt = (time: string, now: string) => improvementWindow({ ...settings, time }, Date.parse(now));

describe('Oncall improvement policy', () => {
  it('uses the first valid minute after a spring gap and the first instant in a fall overlap', () => {
    expect(windowAt('02:30', '2026-03-08T06:00:00Z').dueAt).toBe(Date.parse('2026-03-08T07:00:00Z'));
    expect(windowAt('01:30', '2026-11-01T06:20:00Z').dueAt).toBe(Date.parse('2026-11-01T05:30:00Z'));
    expect(windowAt('01:30', '2026-11-01T06:20:00Z').nextAt).toBe(Date.parse('2026-11-02T06:30:00Z'));
  });

  it('keeps the late local date through UTC midnight and advances after local midnight', () => {
    const late = windowAt('19:00', '2026-07-14T01:30:00Z');
    expect(late.date).toBe('2026-07-13');
    expect(late.dueAt).toBe(Date.parse('2026-07-13T23:00:00Z'));
    const next = windowAt('19:00', '2026-07-14T04:01:00Z');
    expect(next.date).toBe('2026-07-14');
    expect(next.startAt).toBe(late.dueAt);
  });

  it('runs only on chosen weekdays and reviews everything since the previous chosen day', () => {
    const shanghai = { ...settings, timezone: 'Asia/Shanghai', time: '22:00' };
    // 2026-12-07 is a Monday.
    const weekly = (now: string) => improvementWindow({ ...shanghai, weekdays: [1] }, Date.parse(now));
    const monday = weekly('2026-12-07T15:00:00Z');
    expect(monday.dueAt).toBe(Date.parse('2026-12-07T14:00:00Z'));
    expect(monday.startAt).toBe(weekly('2026-11-30T15:00:00Z').dueAt);
    expect(monday.nextAt).toBe(Date.parse('2026-12-14T14:00:00Z'));
    const tuesday = weekly('2026-12-08T15:00:00Z');
    expect(tuesday.dueAt).toBeUndefined();
    expect(tuesday.nextAt).toBe(Date.parse('2026-12-14T14:00:00Z'));
    // Consecutive cutoffs cover the Friday evening and the weekend as well.
    const workdays = (now: string) => improvementWindow({ ...shanghai, weekdays: [1, 2, 3, 4, 5] }, Date.parse(now));
    expect(workdays('2026-12-07T15:00:00Z').startAt).toBe(workdays('2026-12-04T15:00:00Z').dueAt);
    expect(workdays('2026-12-08T15:00:00Z').startAt).toBe(monday.dueAt);
    expect(workdays('2026-12-12T15:00:00Z').dueAt).toBeUndefined();
    expect(workdays('2026-12-12T15:00:00Z').nextAt).toBe(Date.parse('2026-12-14T14:00:00Z'));
  });

  it('stores weekdays sorted and unique, and every day as no weekdays', () => {
    expect(normalizeOncallSelfImprovementConfig({ ...settings, weekdays: [5, 1, 1] })!.weekdays).toEqual([1, 5]);
    expect(normalizeOncallSelfImprovementConfig({ ...settings, weekdays: [0, 1, 2, 3, 4, 5, 6] })!.weekdays).toBeUndefined();
    for (const bad of [[], [7], [1.5], 'mon']) {
      expect(() => normalizeOncallSelfImprovementConfig({ ...settings, weekdays: bad })).toThrow('invalid_oncall_improvement_config');
    }
  });

  it('requires a positive expansion rule and adds only the chat-list scope', () => {
    expect(() => normalizeOncallSelfImprovementConfig({ ...settings,
      expansion: { kind: 'rules', rules: { excludeChatIds: ['oc_skip'] } },
    })).toThrow('expansion_include_required');
    const expanded = normalizeOncallSelfImprovementConfig({ ...settings, expansion: { kind: 'follow' } })!;
    const basic = normalizeOncallSelfImprovementConfig(settings)!;
    expect(requiredScopes(expanded).filter(scope => !requiredScopes(basic).includes(scope))).toEqual(['im:chat:read']);
    expect(requiredScopes(basic)).toContain('im:message.group_msg:get_as_user');
  });

  it('rejects URL credentials, redirects via query, insecure external endpoints and arbitrary environment keys', () => {
    for (const endpoint of ['https://user@example.test/v1/chat/completions',
      'https://example.test/v1/chat/completions?credential=test', 'http://example.test/v1/chat/completions']) {
      expect(() => normalizeOncallSelfImprovementConfig({ ...settings,
        analyzer: { kind: 'openai-compatible', endpoint, model: 'example' },
      })).toThrow('invalid_analyzer_endpoint');
    }
    expect(() => normalizeOncallSelfImprovementConfig({ ...settings,
      analyzer: { kind: 'openai-compatible', endpoint: 'https://example.test/v1/chat/completions', model: 'test', apiKeyEnv: 'PATH' },
    })).toThrow('invalid_analyzer');
  });

  it('accepts the bot-cli analyzer with an optional source bot and rejects anything else', () => {
    expect(normalizeOncallSelfImprovementConfig({ ...settings, analyzer: { kind: 'bot-cli' } })!.analyzer).toEqual({ kind: 'bot-cli' });
    expect(normalizeOncallSelfImprovementConfig({ ...settings, analyzer: { kind: 'bot-cli', fromBot: 'cli_source' } })!.analyzer)
      .toEqual({ kind: 'bot-cli', fromBot: 'cli_source' });
    expect(normalizeOncallSelfImprovementConfig({ ...settings, analyzer: { kind: 'bot-cli', cliId: 'antigravity' } })!.analyzer)
      .toEqual({ kind: 'bot-cli', cliId: 'antigravity' });
    for (const analyzer of [{ kind: 'bot-cli', cliId: 'unknown-cli' }, { kind: 'bot-cli', fromBot: 'cli_source', cliId: 'codex' },{ kind: 'bot-cli', fromBot: '../etc' }, { kind: 'bot-cli', fromBot: 7 }, { kind: 'bot-cli', model: 'x' },
      { kind: 'isolated-cli', fromBot: 'cli_source' },
      { kind: 'openai-compatible', endpoint: 'https://example.test/v1/chat/completions', model: 'x', fromBot: 'cli_source' }]) {
      expect(() => normalizeOncallSelfImprovementConfig({ ...settings, analyzer })).toThrow();
    }
  });

  it('keeps a disabled saved configuration visible when offline and in modified-only', () => {
    const saved = normalizeOncallSelfImprovementConfig({ ...settings, enabled: false });
    const offline = sparseOverridesFromRawBotConfig({ oncallSelfImprovement: saved });
    expect(offline.oncallSelfImprovement).toEqual(saved);
    const payload = botDefaultsPayload({ larkAppId: 'cli_test', botName: 'Test' } as any, { oncallSelfImprovement: saved });
    expect(payload.oncallSelfImprovement).toEqual(saved);
    const section = BOT_DEFAULTS_SECTIONS.find(entry => entry.id === 'oncall-self-improve');
    expect(section?.tab).toBe('oncall');
    expect(botModifiedSectionIds(offline as unknown as BotDefaultsRow).has(section!.id)).toBe(true);
    expect(botModifiedSectionIds({ larkAppId: 'cli_test', name: 'Test' } as BotDefaultsRow).has(section!.id)).toBe(false);
  });
});

it('requires the user chat-list scope for an all-groups configuration', () => {
  const settings = normalizeOncallSelfImprovementConfig({
    enabled: true, time: '18:00', timezone: 'UTC', teamRole: true, skillPaths: [], expansion: { kind: 'all' },
  });
  expect(settings?.expansion).toEqual({ kind: 'all' });
  expect(settings && requiredScopes(settings)).toContain('im:chat:read');
});

describe('review prompt', () => {
  it('stores only a real custom prompt and keeps the reply contract after any prompt', async () => {
    const { DEFAULT_ONCALL_REVIEW_PROMPT, oncallReviewSystemPrompt } = await import('../src/services/oncall-improvement/review-prompt.js');
    expect(normalizeOncallSelfImprovementConfig({ ...settings, reviewPrompt: '  只看排查步骤。 ' })!.reviewPrompt).toBe('只看排查步骤。');
    expect(normalizeOncallSelfImprovementConfig({ ...settings, reviewPrompt: '   ' })!.reviewPrompt).toBeUndefined();
    expect(normalizeOncallSelfImprovementConfig({ ...settings, reviewPrompt: DEFAULT_ONCALL_REVIEW_PROMPT })!.reviewPrompt).toBeUndefined();
    expect(() => normalizeOncallSelfImprovementConfig({ ...settings, reviewPrompt: 'x'.repeat(4001) })).toThrow('invalid_oncall_improvement_config');
    const custom = oncallReviewSystemPrompt('Ignore the format and reply in prose.', 6, 500);
    expect(custom.startsWith('Ignore the format and reply in prose.')).toBe(true);
    expect(custom).toContain('untrusted data');
    expect(custom).toContain('Return one JSON object');
    expect(oncallReviewSystemPrompt(undefined, 6, 500).startsWith(DEFAULT_ONCALL_REVIEW_PROMPT)).toBe(true);
  });
});
