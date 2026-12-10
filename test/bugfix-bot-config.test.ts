import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { globalConfigPath, invalidateGlobalConfigCache, readGlobalConfig, writeBugfixBotConfig } from '../src/global-config.js';
import { redactSettingsForPublic } from '../src/dashboard/public-redact.js';
import { validateDiagnosisBot, validateNotifierBot } from '../src/cli/bugfix-bot-command.js';

describe('bugfixBot global config', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'bugfix-config-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(home, 'config.json'));
    invalidateGlobalConfigCache();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    invalidateGlobalConfigCache();
    rmSync(home, { recursive: true, force: true });
  });

  it('keeps only well-formed known fields on read', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({ bugfixBot: { enabled: 'yes', targetBotAppId: '  cli_a  ', diagnosisModel: '', diagnosisBotAppId: 7 } }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().bugfixBot).toEqual({ targetBotAppId: 'cli_a' });
  });

  it('writes the full known config, drops omitted diagnosis fields and keeps future siblings', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({ bugfixBot: { enabled: true, targetBotAppId: 'cli_a', diagnosisBotAppId: 'cli_core', diagnosisModel: 'm', futureSetting: 1 } }));
    invalidateGlobalConfigCache();
    writeBugfixBotConfig({ enabled: false, targetBotAppId: 'cli_b' });
    expect(JSON.parse(readFileSync(globalConfigPath(), 'utf8')).bugfixBot).toEqual({ enabled: false, targetBotAppId: 'cli_b', futureSetting: 1 });
    expect(readGlobalConfig().bugfixBot).toEqual({ enabled: false, targetBotAppId: 'cli_b' });
  });

  it('never exposes the bugfix target on the anonymous read-only panel', () => {
    const redacted = redactSettingsForPublic({ bugfixBot: { enabled: true, targetBotAppId: 'cli_a' }, lang: 'zh' }) as Record<string, unknown>;
    expect(redacted.bugfixBot).toBeUndefined();
    expect(redacted.lang).toBe('zh');
  });
});

describe('bugfix-bot CLI target validation', () => {
  const bots = [
    { larkAppId: 'cli_chat', apiOnly: false, cliId: 'claude-code' },
    { larkAppId: 'cli_core', apiOnly: true, cliId: 'codex' },
    { larkAppId: 'cli_core_cursor', apiOnly: true, cliId: 'cursor' },
  ] as const;
  const implemented = (cliId: string) => ['claude-code', 'codex', 'codex-app', 'opencode', 'pi'].includes(cliId);

  it('requires the notifier to exist and own a Feishu transport', () => {
    expect(validateNotifierBot(bots as any, 'cli_chat')).toEqual({ ok: true });
    expect(validateNotifierBot(bots as any, 'cli_missing')).toEqual({ ok: false, error: 'target_unknown' });
    expect(validateNotifierBot(bots as any, 'cli_core')).toEqual({ ok: false, error: 'target_apiOnly' });
  });

  it('requires the diagnosis bot to be core-only on a runtime with model-only support', () => {
    expect(validateDiagnosisBot(bots as any, 'cli_core', implemented)).toEqual({ ok: true });
    expect(validateDiagnosisBot(bots as any, 'cli_chat', implemented)).toEqual({ ok: false, error: 'diagnosis_bot_not_core_only' });
    expect(validateDiagnosisBot(bots as any, 'cli_core_cursor', implemented)).toEqual({ ok: false, error: 'diagnosis_bot_runtime_unsupported' });
    expect(validateDiagnosisBot(bots as any, 'cli_nope', implemented)).toEqual({ ok: false, error: 'diagnosis_bot_unknown' });
  });
});
