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
    expect(next.startAt).toBe(Date.parse('2026-07-14T04:00:00Z'));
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
