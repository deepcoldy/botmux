import { EventEmitter } from 'node:events';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotConfig } from '../src/bot-registry.js';
import { analyzerFor, currentBotCliUnavailableReason } from '../src/services/oncall-improvement/analyzer.js';

const deps = vi.hoisted(() => ({ spawn: vi.fn(), locate: vi.fn(), managedSettings: [] as string[] }));
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), spawn: deps.spawn,
}));
vi.mock('../src/services/cli-credential-source.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/cli-credential-source.js')>(),
  CLAUDE_MANAGED_SETTINGS_PATHS: deps.managedSettings,
}));
vi.mock('../src/core/system-bwrap.js', () => ({ systemBwrapPath: () => '/test/bwrap' }));
vi.mock('../src/utils/executable.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/utils/executable.js')>(), locateExecutable: deps.locate,
}));

const settings = { kind: 'bot-cli', scope: 'current-bot' } as const;
const answer = '{"edits":[]}';
const codexEvents = [
  { type: 'item.completed', item: { type: 'agent_message', text: answer } },
  { type: 'turn.completed' },
].map(event => JSON.stringify(event)).join('\n');
const claudeAnswer = JSON.stringify({ type: 'result', subtype: 'success', result: answer });
const codexHelp = '--no-tools --ignore-user-config --ignore-rules --model';
const claudeHelp = '--tools --strict-mcp-config --setting-sources --no-session-persistence --disable-slash-commands --system-prompt --model';

function childReturning(value: string) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const auth = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stdio: [stdin, stdout, null, auth], kill: vi.fn() });
  const chunks: string[] = [];
  const credentials: string[] = [];
  stdin.on('data', chunk => chunks.push(chunk.toString()));
  auth.on('data', chunk => credentials.push(chunk.toString()));
  stdin.on('finish', () => {
    stdout.end(value);
    queueMicrotask(() => child.emit('close', 0));
  });
  return { child, chunks, credentials };
}

let root: string;
let profile: string;
let binary: string;
const signal = new AbortController().signal;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'oncall-native-cli-')));
  profile = join(root, 'own-profile');
  binary = join(root, 'native-cli');
  mkdirSync(profile);
  writeFileSync(binary, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  vi.stubEnv('BOTMUX_SANDBOX', undefined);
  vi.stubEnv('HOME', root);
  vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(root, 'config.json'));
  for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_ACCESS_TOKEN', 'OPENAI_BASE_URL',
    'OPENAI_API_KEY', 'CODEX_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
    'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'NODE_OPTIONS',
    'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE', 'CLI_EXTRA_ARGS']) vi.stubEnv(key, undefined);
  deps.managedSettings.length = 0;
  deps.locate.mockReset().mockReturnValue(binary);
  deps.spawn.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function fixture(cliId: 'codex' | 'claude-code', overrides: Partial<BotConfig> = {}): BotConfig {
  return { larkAppId: 'cli_own', larkAppSecret: 'fixture', cliId,
    cliConfigDir: profile, model: 'fixture-model', ...overrides } as BotConfig;
}

describe.skipIf(process.platform !== 'linux')('current Bot analyzer', () => {
  it.each([
    ['codex', codexHelp, codexEvents, 'codex'],
    ['claude-code', claudeHelp, claudeAnswer, 'claude'],
  ] as const)('runs %s with its model and no-tools isolation', async (cliId, help, output, executable) => {
    const token = 'sk-ant-oat01-fixture';
    writeFileSync(join(profile, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'owned-fixture-key' }));
    writeFileSync(join(profile, '.credentials.json'), JSON.stringify({ claudeAiOauth: { expiresAt: Date.now() + 360_000, accessToken: token } }));
    const run = childReturning(output);
    deps.spawn.mockReturnValueOnce(childReturning(help).child).mockReturnValueOnce(run.child);
    const bot = fixture(cliId, { env: { BOTMUX_LARK_APP_ID: 'cli_other', BOTMUX_OWNER_OPEN_ID: 'ou_other' } });

    await expect(analyzerFor(settings, bot, root).analyze('Review only', '{"evidence":[]}', signal)).resolves.toBe(answer);
    expect(deps.locate).toHaveBeenCalledWith(executable, { PATH: process.env.PATH });
    expect(deps.spawn).toHaveBeenCalledTimes(2);
    const [program, argv, options] = deps.spawn.mock.calls[1]!;
    expect(program).toBe('/test/bwrap');
    expect(argv).toEqual(expect.arrayContaining(['--ro-bind', binary, '/analyzer', '--chdir', '/work', '--model=fixture-model']));
    expect(argv).not.toContain(profile);
    expect(options.env).not.toHaveProperty('BOTMUX_LARK_APP_ID');
    expect(options.env).not.toHaveProperty('BOTMUX_OWNER_OPEN_ID');
    expect(run.chunks.join('')).toBe('{"evidence":[]}');
    if (cliId === 'codex') {
      expect(argv).toEqual(expect.arrayContaining(['--no-tools', '--ignore-user-config', '--ignore-rules']));
      expect(argv.slice(argv.indexOf('--sandbox'), argv.indexOf('--sandbox') + 2)).toEqual(['--sandbox', 'read-only']);
      expect(JSON.parse(run.credentials.join(''))).toEqual({ auth_mode: 'apikey', OPENAI_API_KEY: 'owned-fixture-key' });
    } else {
      expect(argv.slice(argv.indexOf('--tools'), argv.indexOf('--tools') + 2)).toEqual(['--tools', '']);
      expect(argv).toEqual(expect.arrayContaining(['--strict-mcp-config', '{"mcpServers":{}}', '--no-session-persistence']));
      expect(options.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(token);
    }
  });

  it.each([
    [{ cliId: 'traex' }, 'isolated_cli_adapter'],
    [{ cliId: 'opencode' }, 'isolated_cli_adapter'],
    [{ cliId: 'antigravity' }, 'isolated_cli_adapter'],
    [{ wrapperCli: '/test/wrapper' }, 'isolated_cli_native_required'],
    [{ credentialsSourceDir: '/test/separate' }, 'isolated_cli_custom_login'],
    [{ cliLaunchMode: 'forge-traex' }, 'isolated_cli_launch_config'],
    [{ codexProfile: 'alternate' }, 'isolated_cli_launch_config'],
    [{ codexInstancePool: { enabled: false } }, 'isolated_cli_launch_config'],
    [{ codexAuthSync: 'isolated', cliConfigDir: undefined, env: { OPENAI_BASE_URL: 'https://example.test' } }, 'isolated_cli_custom_login'],
    [{ codexAuthSync: 'isolated', cliConfigDir: undefined, env: { OPENAI_API_KEY: 'fixture' } }, 'isolated_cli_custom_login'],
    [{ readIsolation: true }, 'isolated_cli_sandbox'],
    [{ env: { OPENAI_BASE_URL: 'https://example.test' } }, 'isolated_cli_custom_login'],
    [{ env: { CODEX_API_KEY: 'fixture' } }, 'isolated_cli_custom_login'],
    [{ env: { CODEX_ACCESS_TOKEN: 'fixture.identity' } }, 'isolated_cli_custom_login'],
    [{ cliConfigDir: undefined, existingAppServer: { endpoint: 'unix:///fixture/server.sock' } }, 'isolated_cli_backend'],
    [{ cliConfigDir: undefined, backendType: 'remote-runner' }, 'isolated_cli_backend'],
    [{ cliConfigDir: undefined, backendType: 'riff' }, 'isolated_cli_backend'],
    [{ cliConfigDir: undefined, backendType: 'mojo' }, 'isolated_cli_backend'],
    [{ cliConfigDir: undefined, backendType: 'orca' }, 'isolated_cli_backend'],
    [{ cliConfigDir: undefined, remoteRunner: {} }, 'isolated_cli_backend'],
    [{ codexRpcInput: true }, 'isolated_cli_backend'],
  ] as const)('reports why a launch configuration is unsupported (%j)', (overrides, reason) => {
    const bot = fixture('codex', overrides as Partial<BotConfig>);
    expect(currentBotCliUnavailableReason(bot, root)).toBe(reason);
    expect(() => analyzerFor(settings, bot, root)).toThrow(reason);
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it('reports the unsupported platform before checking the executable', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
      expect(currentBotCliUnavailableReason(fixture('codex'), root)).toBe('isolated_cli_platform');
      expect(() => analyzerFor(settings, fixture('codex'), root)).toThrow('isolated_cli_platform');
    } finally { Object.defineProperty(process, 'platform', platform); }
    expect(deps.locate).not.toHaveBeenCalled();
  });

  it('reports the first blocker when a wrapper also has an active proxy', () => {
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.example.test');
    expect(currentBotCliUnavailableReason(fixture('codex', { wrapperCli: '/test/wrapper' }), root))
      .toBe('isolated_cli_native_required');
  });

  it('diagnoses a shell wrapper without running it, and uses the same failure at runtime', async () => {
    writeFileSync(binary, '#!/bin/sh\nexit 0\n');
    const bot = fixture('codex', { cliPathOverride: binary });
    expect(currentBotCliUnavailableReason(bot, root)).toBe('isolated_cli_native_required');
    await expect(analyzerFor(settings, bot, root).analyze('Review', 'fixture evidence', signal))
      .rejects.toThrow('isolated_cli_native_required');
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  function isolatedFixture() {
    const globalHome = join(root, '.codex');
    const other = join(root, 'bots', 'cli_other', 'codex');
    for (const [dir, key] of [[globalHome, 'global'], [other, 'other']] as const) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: key }));
    }
    vi.stubEnv('CODEX_HOME', other);
    const bot = fixture('codex', { cliConfigDir: undefined, codexAuthSync: 'isolated' });
    const dataDir = join(root, 'sessions');
    const own = join(root, 'bots', bot.larkAppId, 'codex');
    return { bot, dataDir, own, other, globalHome };
  }

  it('uses the isolated Bot login instead of the inherited sibling or global profile', async () => {
    const { bot, dataDir, own } = isolatedFixture();
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt', tokens: { access_token: 'own-access', id_token: 'own-id', refresh_token: 'own-refresh' },
    }));
    const probe = childReturning(codexHelp);
    const run = childReturning(codexEvents);
    deps.spawn.mockReturnValueOnce(probe.child).mockReturnValueOnce(run.child);

    await expect(analyzerFor(settings, bot, dataDir).analyze('Review', 'fixture evidence', signal)).resolves.toBe(answer);
    expect(probe.credentials).toEqual([]);
    expect(run.chunks.join('')).toBe('fixture evidence');
    expect(JSON.parse(run.credentials.join('')).tokens).toEqual({
      access_token: 'own-access', id_token: 'own-id', refresh_token: '',
    });
    const argv = deps.spawn.mock.calls[1]![1];
    expect(argv).toEqual(expect.arrayContaining(['--sandbox', 'read-only', '--no-tools', '--ignore-user-config']));
    expect(argv).not.toContain(own);
  });

  it.each(['missing', 'sibling directory', 'global directory', 'global auth symlink', 'global auth hard link'] as const)(
    'does not send evidence from an isolated Bot with a %s login', async setup => {
      const { bot, dataDir, own, other, globalHome } = isolatedFixture();
      if (setup === 'sibling directory' || setup === 'global directory') {
        mkdirSync(join(own, '..'), { recursive: true });
        symlinkSync(setup === 'sibling directory' ? other : globalHome, own, 'dir');
      } else if (setup !== 'missing') {
        mkdirSync(own, { recursive: true });
        const globalAuth = join(globalHome, 'auth.json');
        const ownAuth = join(own, 'auth.json');
        if (setup === 'global auth symlink') symlinkSync(globalAuth, ownAuth);
        else linkSync(globalAuth, ownAuth);
      }
      const probe = childReturning(codexHelp);
      deps.spawn.mockReturnValueOnce(probe.child);
      await expect(analyzerFor(settings, bot, dataDir).analyze('Review', 'fixture evidence', signal))
        .rejects.toThrow(setup.endsWith('directory') ? 'isolated_cli_profile_unreadable' : 'isolated_cli_isolated_login_required');
      expect(deps.spawn).toHaveBeenCalledTimes(1);
      expect(probe.chunks.join('')).toBe('');
      expect(probe.credentials).toEqual([]);
    },
  );

  it('checks the isolated Bot config for custom model providers before reading its login', async () => {
    const { bot, dataDir, own } = isolatedFixture();
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, 'config.toml'), 'model_provider = "local_bridge"');
    expect(currentBotCliUnavailableReason(bot, dataDir)).toBe('isolated_cli_model_provider');
    deps.spawn.mockReturnValueOnce(childReturning(codexHelp).child);
    await expect(analyzerFor(settings, bot, dataDir).analyze('Review', 'fixture evidence', signal))
      .rejects.toThrow('isolated_cli_model_provider');
    expect(deps.spawn).toHaveBeenCalledTimes(1);
  });

  it('stops if an isolated Bot switches to shared auth during the capability probe', async () => {
    const { bot, dataDir, own } = isolatedFixture();
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'own' }));
    let current = bot;
    const probe = childReturning(codexHelp);
    deps.spawn.mockImplementationOnce(() => {
      current = { ...bot, codexAuthSync: 'shared' };
      return probe.child;
    });
    await expect(analyzerFor(settings, bot, dataDir, () => current).analyze('Review', 'fixture evidence', signal))
      .rejects.toThrow('authority_changed');
    expect(deps.spawn).toHaveBeenCalledTimes(1);
    expect(probe.credentials).toEqual([]);
  });

  it('keeps the legacy isolated-cli analyzer from using the global login for an isolated Bot', async () => {
    const { bot, dataDir } = isolatedFixture();
    await expect(analyzerFor({ kind: 'isolated-cli' }, bot, dataDir).analyze('Review', 'fixture evidence', signal))
      .rejects.toThrow('isolated_cli_unsupported');
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it.each([undefined, 'pty', 'tmux', 'herdr', 'zellij', 'zmx', 'hc'] as const)('keeps verified local native backend %s available', backendType => {
    expect(() => analyzerFor(settings, fixture('codex', { cliConfigDir: undefined, backendType }), root)).not.toThrow();
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it('does not fall back to native Claude OAuth for a Bot configured with Bedrock', () => {
    const bot = fixture('claude-code', { env: { CLAUDE_CODE_USE_BEDROCK: '1' } });
    expect(() => analyzerFor(settings, bot, root)).toThrow('isolated_cli_custom_login');
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it.each([
    ['codex', 'config.toml', 'model_provider = "private"', codexHelp, 'isolated_cli_model_provider'],
    ['codex', 'config.toml', 'model_provider = "openai"\npreferred_auth_method = "chatgpt"', codexHelp, 'isolated_cli_custom_login'],
    ['codex', 'config.toml', 'model_provider = "openai"\n[model_providers.openai]\nbase_url = "http://127.0.0.1:9/v1"', codexHelp, 'isolated_cli_custom_login'],
    ['codex', 'config.toml', 'cli_auth_credentials_store = "keyring"', codexHelp, 'isolated_cli_custom_login'],
    ['codex', 'config.toml', 'chatgpt_base_url = "https://chatgpt.example.test"', codexHelp, 'isolated_cli_custom_login'],
    ['codex', 'config.toml', '[network]\nenabled = true', codexHelp, 'isolated_cli_custom_login'],
    ['claude-code', 'settings.json', '{"apiKeyHelper":"/fixture/helper"}', claudeHelp, 'isolated_cli_custom_login'],
    ['codex', 'config.toml', 'model_provider = [', codexHelp, 'isolated_cli_profile_unreadable'],
  ] as const)('refuses an alternate %s profile login before sending anything', async (cliId, file, configuration, help, reason) => {
    writeFileSync(join(profile, file), configuration);
    expect(currentBotCliUnavailableReason(fixture(cliId), root)).toBe(reason);
    const probe = childReturning(help);
    deps.spawn.mockReturnValueOnce(probe.child);
    await expect(analyzerFor(settings, fixture(cliId), root).analyze('Review', 'fixture evidence', signal))
      .rejects.toThrow(reason);
    expect(deps.spawn).toHaveBeenCalledTimes(1);
    expect(probe.chunks.join('')).toBe('');
    expect(probe.credentials).toEqual([]);
  });

  it.each([
    { auth_mode: 'chatgpt', OPENAI_API_KEY: 'apikey-A', tokens: { access_token: 'chat-A', id_token: 'id-A' } },
    { auth_mode: 'chatgpt', OPENAI_API_KEY: 'apikey-A' },
    { auth_mode: 'apikey', tokens: { access_token: 'chat-A', id_token: 'id-A' } },
    // No explicit auth mode: field presence alone must not pick one of two accounts.
    { OPENAI_API_KEY: 'apikey-A', tokens: { access_token: 'chat-A', id_token: 'id-A' } },
  ])('refuses ambiguous or contradictory Codex stored login before sending evidence', async stored => {
    writeFileSync(join(profile, 'auth.json'), JSON.stringify(stored));
    const probe = childReturning(codexHelp);
    const run = childReturning(codexEvents);
    deps.spawn.mockReturnValueOnce(probe.child).mockReturnValueOnce(run.child);
    await expect(analyzerFor(settings, fixture('codex'), root).analyze('Review', 'fixture evidence', signal))
      .rejects.toThrow('isolated_cli_login_conflict');
    expect(deps.spawn).toHaveBeenCalledTimes(1);
    expect(probe.chunks.join('')).toBe('');
    expect(run.chunks).toEqual([]);
  });

  it('uses effective session environment overrides and respects Bot-level removals', () => {
    writeFileSync(join(root, 'config.json'), JSON.stringify({ sessionEnv: { set: { OPENAI_BASE_URL: 'https://example.test' } } }));
    expect(() => analyzerFor(settings, fixture('codex'), root)).toThrow('isolated_cli_custom_login');
    expect(() => analyzerFor(settings, fixture('codex', { envUnset: ['OPENAI_BASE_URL'] }), root)).not.toThrow();
    vi.stubEnv('CODEX_ACCESS_TOKEN', 'fixture.inherited.identity');
    expect(() => analyzerFor(settings, fixture('codex', { envUnset: ['OPENAI_BASE_URL'] }), root)).toThrow('isolated_cli_custom_login');
    expect(() => analyzerFor(settings, fixture('codex', { envUnset: ['OPENAI_BASE_URL'], envPolicy: { mode: 'strict' } }), root)).not.toThrow();
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it.each(['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'NODE_EXTRA_CA_CERTS', 'NODE_OPTIONS', 'CLI_EXTRA_ARGS'])(
    'refuses and explains the effective %s override', key => {
      vi.stubEnv('NO_PROXY', 'localhost');
      vi.stubEnv(key, key === 'CLI_EXTRA_ARGS' ? '-c model_provider="relay"' : '/fixture/network');
      const reason = key.toLowerCase().endsWith('_proxy') ? 'isolated_cli_proxy' : 'isolated_cli_environment';
      expect(currentBotCliUnavailableReason(fixture('codex'), root)).toBe(reason);
      expect(() => analyzerFor(settings, fixture('codex'), root)).toThrow(reason);
      expect(deps.spawn).not.toHaveBeenCalled();
    },
  );

  it.each(['no_proxy', 'NO_PROXY'])('allows %s without an active proxy', async key => {
    vi.stubEnv(key, 'localhost,127.0.0.1');
    const bot = fixture('codex');
    writeFileSync(join(profile, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture' }));
    deps.spawn.mockReturnValueOnce(childReturning(codexHelp).child).mockReturnValueOnce(childReturning(codexEvents).child);
    expect(currentBotCliUnavailableReason(bot, root)).toBeUndefined();
    await expect(analyzerFor(settings, bot, root).analyze('Review', 'fixture evidence', signal)).resolves.toBe(answer);
    for (const [, , options] of deps.spawn.mock.calls) expect(options.env).not.toHaveProperty(key);
  });

  it('uses the Bot’s effective HOME and PATH for native login and executable lookup', async () => {
    const ownHome = join(root, 'bot-home');
    const ownPath = join(root, 'bot-bin');
    mkdirSync(join(ownHome, '.codex'), { recursive: true });
    writeFileSync(join(ownHome, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'bot-home-key' }));
    const run = childReturning(codexEvents);
    deps.spawn.mockReturnValueOnce(childReturning(codexHelp).child).mockReturnValueOnce(run.child);
    const bot = fixture('codex', { cliConfigDir: undefined, env: { HOME: ownHome, PATH: ownPath } });
    await expect(analyzerFor(settings, bot, root).analyze('Review', 'fixture evidence', signal)).resolves.toBe(answer);
    expect(deps.locate).toHaveBeenCalledWith('codex', { PATH: ownPath });
    expect(JSON.parse(run.credentials.join('')).OPENAI_API_KEY).toBe('bot-home-key');
  });

  it.each([
    ['codex', 'auth.json', JSON.stringify({ OPENAI_API_KEY: 'fixture' }), codexHelp, codexEvents],
    ['claude-code', '.credentials.json', JSON.stringify({ claudeAiOauth: { expiresAt: Date.now() + 360_000,
      accessToken: 'sk-ant-oat01-fixture' } }), claudeHelp, claudeAnswer],
  ] as const)('expands the explicit home profile for %s', async (cliId, file, login, help, output) => {
    writeFileSync(join(root, file), login);
    deps.spawn.mockReturnValueOnce(childReturning(help).child).mockReturnValueOnce(childReturning(output).child);
    await expect(analyzerFor(settings, fixture(cliId, { cliConfigDir: '~' }), root).analyze('Review', 'fixture evidence', signal))
      .resolves.toBe(answer);
  });

  it.each(['settings.json', 'settings.local.json', 'managed-settings.json'])('rejects Claude login overrides in %s', async file => {
    const checkout = join(root, 'oncall-project');
    mkdirSync(join(checkout, '.claude'), { recursive: true });
    const settingsPath = join(checkout, '.claude', file);
    if (file === 'managed-settings.json') deps.managedSettings.push(settingsPath);
    writeFileSync(settingsPath, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://project.example.test' } }));
    const probe = childReturning(claudeHelp);
    deps.spawn.mockReturnValueOnce(probe.child);
    const bot = fixture('claude-code', { defaultOncall: { enabled: true, workingDir: checkout } });
    await expect(analyzerFor(settings, bot, root).analyze('Review', 'fixture evidence', signal)).rejects.toThrow('isolated_cli_custom_login');
    expect(deps.spawn).toHaveBeenCalledTimes(1);
    expect(probe.chunks.join('')).toBe('');
    expect(probe.credentials).toEqual([]);
  });

  it('checks the effective default working directory when legacy directory fields coexist', async () => {
    const defaultCheckout = join(root, 'default-project');
    const oncallCheckout = join(root, 'oncall-project');
    mkdirSync(join(defaultCheckout, '.claude'), { recursive: true });
    mkdirSync(oncallCheckout, { recursive: true });
    writeFileSync(join(defaultCheckout, '.claude', 'settings.local.json'), JSON.stringify({
      env: { ANTHROPIC_AUTH_TOKEN: 'fixture-project-token' },
    }));
    writeFileSync(join(profile, '.credentials.json'), JSON.stringify({ claudeAiOauth: {
      expiresAt: Date.now() + 360_000, accessToken: 'sk-ant-oat01-fixture',
    } }));
    const probe = childReturning(claudeHelp);
    const run = childReturning(claudeAnswer);
    deps.spawn.mockReturnValueOnce(probe.child).mockReturnValueOnce(run.child);
    const bot = fixture('claude-code', {
      defaultWorkingDir: defaultCheckout,
      defaultOncall: { enabled: true, workingDir: oncallCheckout },
    });
    await expect(analyzerFor(settings, bot, root).analyze('Review', 'fixture evidence', signal))
      .rejects.toThrow('isolated_cli_custom_login');
    expect(deps.spawn).toHaveBeenCalledTimes(1);
    expect(probe.chunks.join('')).toBe('');
    expect(run.chunks).toEqual([]);
  });

  it('rechecks effective session environment before handing data to the subprocess', async () => {
    const probe = childReturning(codexHelp);
    deps.spawn.mockImplementationOnce(() => {
      vi.stubEnv('CODEX_ACCESS_TOKEN', 'fixture.late.agent.identity');
      return probe.child;
    });
    await expect(analyzerFor(settings, fixture('codex'), root).analyze('Review', 'fixture evidence', signal))
      .rejects.toThrow('isolated_cli_custom_login');
    expect(deps.spawn).toHaveBeenCalledTimes(1);
    expect(probe.chunks.join('')).toBe('');
    expect(probe.credentials).toEqual([]);
  });

  it('preserves the explicit network policy before CLI selection', () => {
    expect(() => analyzerFor(settings, fixture('codex', { sandboxNetwork: false }), root)).toThrow('analyzer_network_policy_unsupported');
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it.each([
    ['codex', codexHelp.replace('--no-tools', '')],
    ['claude-code', claudeHelp.replace('--tools', '')],
  ] as const)('does not send evidence to %s when its help lacks the required tools guard', async (cliId, help) => {
    const probe = childReturning(help);
    deps.spawn.mockReturnValueOnce(probe.child);
    await expect(analyzerFor(settings, fixture(cliId), root).analyze('Review', 'fixture evidence', signal))
      .rejects.toThrow('isolated_cli_no_tool_mode_unverified');
    expect(deps.spawn).toHaveBeenCalledTimes(1);
    expect(probe.chunks.join('')).toBe('');
    expect(probe.credentials).toEqual([]);
  });

  it.each([
    [{ readIsolation: true }, 'isolated_cli_sandbox'],
    [{ sandboxNetwork: false }, 'analyzer_network_policy_unsupported'],
    [{ model: 'new-model' }, 'authority_changed'],
    [{ cliConfigDir: undefined, backendType: 'remote-runner' }, 'isolated_cli_backend'],
    [{ codexRpcInput: true }, 'isolated_cli_backend'],
    [{ backendType: 'tmux' }, 'authority_changed'],
  ] as const)('rechecks current Bot eligibility and identity after the CLI capability probe (%j)', async (updated, error) => {
    const bot = fixture('codex');
    let current = bot;
    writeFileSync(join(profile, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture-key' }));
    const probe = childReturning(codexHelp);
    const networkRun = childReturning(codexEvents);
    deps.spawn.mockImplementationOnce(() => {
      current = { ...bot, ...updated };
      return probe.child;
    }).mockReturnValueOnce(networkRun.child);
    await expect(analyzerFor(settings, bot, root, () => current).analyze('Review', 'fixture evidence', signal)).rejects.toThrow(error);
    expect(deps.spawn).toHaveBeenCalledTimes(1);
    expect(probe.chunks.join('')).toBe('');
    expect(probe.credentials).toEqual([]);
    expect(networkRun.chunks).toEqual([]);
  });

  it('leaves the existing isolated mode on its default model', async () => {
    writeFileSync(join(profile, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture-key' }));
    deps.spawn.mockReturnValueOnce(childReturning(codexHelp.replace('--model', '')).child)
      .mockReturnValueOnce(childReturning(codexEvents).child);
    await expect(analyzerFor({ kind: 'isolated-cli' }, fixture('codex'), root).analyze('Review', 'fixture evidence', signal))
      .resolves.toBe(answer);
    expect(deps.spawn.mock.calls[1]![1]).not.toContain('--model=fixture-model');
  });
});
