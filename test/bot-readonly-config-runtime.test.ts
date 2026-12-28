import { describe, expect, it } from 'vitest';
import { parseBotConfigsFromText } from '../src/bot-registry.js';
import { validateBotConfigEntries } from '../src/setup/bots-config-validation.js';

function config(extra: Record<string, unknown> = {}) {
  return [{ larkAppId: 'cli_readonly_config', larkAppSecret: 'fixture-only', cliId: 'claude-code', ...extra }];
}

describe('Bot readonly bots.json contract', () => {
  it('round-trips readonly and every explicit false without changing legacy values', () => {
    const [readonly] = parseBotConfigsFromText(JSON.stringify(config({
      sandbox: 'readonly',
      readOnlyTools: { workspaceCode: false, chatHistory: false, larkRead: false, ghRead: false, extensionsRead: false, webRead: false },
    })));
    expect(readonly.sandbox).toBe('readonly');
    expect(readonly.readOnlyTools).toEqual({ workspaceCode: false, chatHistory: false, larkRead: false, ghRead: false, extensionsRead: false, webRead: false });
    const [legacy] = parseBotConfigsFromText(JSON.stringify(config({ sandbox: true })));
    expect(legacy.sandbox).toBe(true);
    const [scratch] = parseBotConfigsFromText(JSON.stringify(config({ sandbox: 'scratch' })));
    expect(scratch.sandbox).toBe('scratch');
  });

  it('fails closed on unknown categories, malformed extensions and setup writes', () => {
    expect(() => parseBotConfigsFromText(JSON.stringify(config({ sandbox: 'readonly', readOnlyTools: { bash: true } })))).toThrow(/readOnlyTools\.bash/);
    expect(() => parseBotConfigsFromText(JSON.stringify(config({ readOnlyExtensions: [{ name: 'reader', executable: '/bin/sh', commands: { lookup: ['-c'] } }] })))).toThrow(/shell|interpreter/);
    expect(validateBotConfigEntries(config({ sandbox: 'readonly', readOnlyTools: { webRead: 'yes' } })).ok).toBe(false);
    for (const readOnlyExtensions of [
      'not-an-array',
      [{ name: 'reader', executable: '/bin/sh', commands: { lookup: ['-c'] } }],
      [{ name: 'reader', executable: '/opt/reader', commands: { 'not valid': ['lookup'] } }],
      [{ name: 'reader', executable: '/opt/reader', commands: { lookup: ['lookup'] }, unexpected: true }],
    ]) {
      expect(validateBotConfigEntries(config({ sandbox: 'readonly', readOnlyExtensions })).ok).toBe(false);
    }
    expect(validateBotConfigEntries(config({
      sandbox: 'readonly',
      readOnlyExtensions: [{ name: 'reader', executable: '/opt/reader', commands: { lookup: ['lookup', '--read-only'] } }],
    })).ok).toBe(true);
    expect(validateBotConfigEntries(config({ sandbox: 'readonly', readOnlyTools: { webRead: false } })).ok).toBe(true);
  });
});
