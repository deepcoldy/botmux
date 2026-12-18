import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAuditedClaudeHooks } from '../src/adapters/hook-installer.js';
import { readSubstituteClaudeProviderEnv } from '../src/services/substitute-claude-env.js';

describe('substitute process-only Claude configuration', () => {
  let root = '';
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'botmux-substitute-process-settings-')); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it('inherits provider env without settings files, with per-bot values winning', () => {
    const settingsPath = join(root, 'settings.json');
    writeFileSync(settingsPath, JSON.stringify({ env: {
      ANTHROPIC_BASE_URL: 'https://host.fixture',
      ANTHROPIC_AUTH_TOKEN: 'host-token',
      HOST_ONLY: 'host-value',
    } }));
    const merged = readSubstituteClaudeProviderEnv({
      settingsPath,
      botEnv: { ANTHROPIC_BASE_URL: 'https://bot.fixture', BOT_ONLY: 'bot-value' },
      exclude: ['ANTHROPIC_AUTH_TOKEN'],
    });
    expect(merged).toEqual({
      ANTHROPIC_BASE_URL: 'https://bot.fixture',
      HOST_ONLY: 'host-value',
      BOT_ONLY: 'bot-value',
    });
  });

  it.each(['{not-json', '[]', 'null'])('fails closed for malformed provider settings: %s', content => {
    const settingsPath = join(root, 'settings.json');
    writeFileSync(settingsPath, content);
    expect(() => readSubstituteClaudeProviderEnv({ settingsPath, botEnv: {} }))
      .toThrow('substitute_claude_env_unavailable');
  });

  it('builds only the audited lifecycle hooks used by process settings', () => {
    const hooks = buildAuditedClaudeHooks('botmux hook', 'botmux ready', 'botmux prompt', 'botmux stop-failure', 'botmux compact');
    expect(Object.keys(hooks).sort()).toEqual([
      'PermissionRequest', 'PreCompact', 'PreToolUse', 'SessionStart', 'StopFailure', 'UserPromptSubmit',
    ]);
    expect(hooks.SessionStart?.[0]?.hooks[0]?.command).toBe('botmux ready');
    expect(hooks.StopFailure?.[0]?.hooks[0]?.command).toBe('botmux stop-failure');
  });
});
