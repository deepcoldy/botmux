import { describe, expect, it, vi, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateCodexConfigHome } from '../src/services/codex-config-home.js';
import { codexLaunchCatalogEnv } from '../src/services/codex-launch-catalog-env.js';
import type { SessionCliInstanceBindingV1 } from '../src/services/codex-instance-pool.js';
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

  it('allows a legacy migration binding alongside frozen cliConfigDir while still rejecting explicit pool/default/goal bindings', () => {
    const legacy: SessionCliInstanceBindingV1 = {
      version: 1, source: 'legacy', instanceId: null, cliId: 'codex', codexHome: join(homedir(), '.codex'), authMode: 'global',
    };
    expect(validateCodexConfigHome({ cliId: 'codex', backendType: 'tmux', cliConfigDir: home, cliInstanceBinding: legacy })).toBe(home);
    expect(() => validateCodexConfigHome({ cliId: 'codex', backendType: 'tmux', cliConfigDir: home, codexProfileHome: '/other-home', cliInstanceBinding: legacy })).toThrow(/frozen profile/);
    expect(() => validateCodexConfigHome({ cliId: 'codex', backendType: 'tmux', cliConfigDir: home, sandbox: true, cliInstanceBinding: legacy })).toThrow(/Codex cliConfigDir/);
    expect(() => validateCodexConfigHome({ cliId: 'codex', backendType: 'tmux', cliConfigDir: home, codexAuthSync: 'isolated', cliInstanceBinding: legacy })).toThrow(/Codex cliConfigDir/);
    for (const source of ['pool', 'default', 'goal'] as const) {
      const explicit: SessionCliInstanceBindingV1 = {
        version: 1, source, instanceId: source === 'goal' ? null : 'a', cliId: 'codex', codexHome: '/pool-home', authMode: source === 'goal' ? 'shared' : 'isolated',
      };
      expect(() => validateCodexConfigHome({ cliId: 'codex', backendType: 'tmux', cliConfigDir: home, cliInstanceBinding: explicit })).toThrow(/Codex cliConfigDir/);
    }
  });

  it('rejects embedded CR/LF control characters in a frozen cliConfigDir and never puts them in catalog CODEX_HOME', () => {
    expect(() => validateCodexConfigHome({ cliId: 'codex', cliConfigDir: '/data/bad\nLF-home' })).toThrow(/control characters/);
    expect(() => validateCodexConfigHome({ cliId: 'codex', cliConfigDir: '/data/bad\rCR-home' })).toThrow(/control characters/);

    const staleLegacy: SessionCliInstanceBindingV1 = {
      version: 1, source: 'legacy', instanceId: null, cliId: 'codex', codexHome: join(homedir(), '.codex'), authMode: 'global',
    };
    const catalogEnv = codexLaunchCatalogEnv({
      base: {},
      botEnv: {},
      instanceBinding: staleLegacy,
      frozenCodexHome: '/data/bad\nLF-home',
    });
    expect(catalogEnv.CODEX_HOME).toBe(staleLegacy.codexHome);
    expect(catalogEnv.CODEX_HOME).not.toContain('\n');
  });

  it('keeps frozenCodexHome in codexLaunchCatalogEnv over a stale legacy binding, while explicit bindings still win', () => {
    const staleLegacy: SessionCliInstanceBindingV1 = {
      version: 1, source: 'legacy', instanceId: null, cliId: 'codex', codexHome: join(homedir(), '.codex'), authMode: 'global',
    };
    const legacyEnv = codexLaunchCatalogEnv({
      base: { CODEX_HOME: '/ambient-wrong', OPENAI_API_KEY: 'keep-for-legacy' },
      botEnv: {},
      instanceBinding: staleLegacy,
      frozenCodexHome: home,
    });
    expect(legacyEnv.CODEX_HOME).toBe(home);
    expect(legacyEnv.OPENAI_API_KEY).toBe('keep-for-legacy');

    const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-catalog-pool-')));
    try {
      const poolHome = join(tempRoot, 'pool-a');
      mkdirSync(poolHome, { mode: 0o700 });
      writeFileSync(join(poolHome, 'config.toml'), 'cli_auth_credentials_store = "file"\n', { mode: 0o600 });
      writeFileSync(join(poolHome, 'auth.json'), JSON.stringify({ tokens: { access_token: 'fixture-only' } }), { mode: 0o600 });
      const explicitPool: SessionCliInstanceBindingV1 = {
        version: 1, source: 'pool', instanceId: 'a', cliId: 'codex', codexHome: poolHome, authMode: 'isolated',
      };
      const poolEnv = codexLaunchCatalogEnv({
        base: { CODEX_HOME: '/ambient-wrong', OPENAI_API_KEY: 'strip-me' },
        botEnv: {},
        instanceBinding: explicitPool,
        frozenCodexHome: home,
      });
      expect(poolEnv.CODEX_HOME).toBe(poolHome);
      expect(poolEnv.OPENAI_API_KEY).toBeUndefined();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
