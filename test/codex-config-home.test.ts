import { describe, expect, it, vi, afterEach } from 'vitest';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { validateCodexConfigHome } from '../src/services/codex-config-home.js';
import { createCliAdapterSync } from '../src/adapters/cli/registry.js';
import { resolveCodexProfileHome } from '../src/services/codex-profiles.js';
import { parseBotConfigsFromText } from '../src/bot-registry.js';
import { botOneShotProbeEnv } from '../src/core/session-env-resolve.js';
import { assertChangedBotConfigInvariants } from '../src/services/bot-config-invariants.js';

afterEach(() => vi.unstubAllEnvs());
const home = join(homedir(), 'codex-agent-a');
const entry = (extra = {}) => JSON.stringify([{ larkAppId: 'home-test', larkAppSecret: 'test', cliId: 'codex', cliConfigDir: home, backendType: 'tmux', ...extra }]);

describe('managed Codex config directory', () => {
  it('resolves a profile from the selected home despite a different inherited home', () => {
    vi.stubEnv('CODEX_HOME', '/wrong-default');
    const [bot] = parseBotConfigsFromText(entry({ codexProfile: 'selected' }));
    expect(bot!.cliConfigDir).toBe(home);
    expect(resolveCodexProfileHome(bot!)).toBe(home);
    expect(botOneShotProbeEnv({}, bot!).env.CODEX_HOME).toBe(home);
    expect(process.env.CODEX_HOME).toBe('/wrong-default');
  });

  it('binds config, skills, resume command and child env to one home', () => {
    const adapter = createCliAdapterSync('codex', undefined, { configDir: home });
    expect(adapter.spawnEnv).toEqual({ CODEX_HOME: home });
    expect(adapter.mcpGateway?.configPath).toBe(join(home, 'config.toml'));
    expect(adapter.skillsDir).toBe(join(home, 'skills'));
    expect(adapter.authPaths).toEqual([home]);
    expect(adapter.buildResumeCommand?.({ sessionId: 'test', cliSessionId: 'native' } as any))
      .toBe('codex resume native');
    expect(adapter.buildResumeCommandEnv?.({})).toEqual({ CODEX_HOME: home });
    expect(createCliAdapterSync('codex').spawnEnv).toBeUndefined();
  });

  it('rejects a conflicting frozen profile rather than watching the wrong home', () => {
    expect(() => validateCodexConfigHome({ cliId: 'codex', cliConfigDir: home, codexProfileHome: '/old-home' })).toThrow(/frozen profile/);
    expect(validateCodexConfigHome({ cliId: 'codex', cliConfigDir: home, codexProfileHome: home })).toBe(home);
  });

  it.each([{ sandbox: true }, { codexAuthSync: 'isolated' }, { readIsolation: true }, { wrapperCli: 'wrapper' }, { backendType: 'riff' }, { existingAppServer: {} }])('rejects competing home ownership %j', extra => {
    expect(() => parseBotConfigsFromText(entry(extra))).toThrow(/Codex cliConfigDir/);
  });

  it('does not let ordinary env override the authoritative home', () => {
    const [bot] = parseBotConfigsFromText(entry({ env: { CODEX_HOME: '/wrong-home', HTTPS_PROXY: 'http://127.0.0.1:9999' } }));
    expect(bot!.env?.CODEX_HOME).toBeUndefined();
    expect(bot!.env?.HTTPS_PROXY).toBe('http://127.0.0.1:9999');
    expect(resolveCodexProfileHome(bot!)).toBe(home);
  });

  it('invalidates probe caches when only the selected home changes', () => {
    const a = botOneShotProbeEnv({}, { cliId: 'codex', cliConfigDir: home });
    const b = botOneShotProbeEnv({}, { cliId: 'codex', cliConfigDir: `${home}-b` });
    expect(a.fingerprint).not.toBe(b.fingerprint);
  });

  it('rejects incompatible writes without locking unrelated legacy entries', () => {
    const invalid = { larkAppId: 'legacy', cliId: 'codex', cliConfigDir: home, sandbox: true };
    expect(() => assertChangedBotConfigInvariants([], [invalid])).toThrow('codex_config_home_conflict');
    expect(() => assertChangedBotConfigInvariants([invalid], [invalid, { larkAppId: 'valid', cliId: 'codex', cliConfigDir: home }])).not.toThrow();
  });
});
