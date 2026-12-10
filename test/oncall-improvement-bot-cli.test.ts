import { EventEmitter } from 'node:events';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotConfig } from '../src/bot-registry.js';
import { ANALYZER_TIMEOUT_MS, analyzerFor, supportsCurrentBotCli } from '../src/services/oncall-improvement/analyzer.js';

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
  it('runs Claude with its own model and no-tools isolation', async () => {
    const token = 'sk-ant-oat01-fixture';
    writeFileSync(join(profile, '.credentials.json'), JSON.stringify({ claudeAiOauth: { expiresAt: Date.now() + 360_000, accessToken: token } }));
    const run = childReturning(claudeAnswer);
    deps.spawn.mockReturnValueOnce(childReturning(claudeHelp).child).mockReturnValueOnce(run.child);
    const bot = fixture('claude-code', { env: { BOTMUX_LARK_APP_ID: 'cli_other', BOTMUX_OWNER_OPEN_ID: 'ou_other' } });

    await expect(analyzerFor(settings, bot, root).analyze('Review only', '{"evidence":[]}', signal)).resolves.toBe(answer);
    expect(deps.locate).toHaveBeenCalledWith('claude', { PATH: process.env.PATH });
    expect(deps.spawn).toHaveBeenCalledTimes(2);
    const [program, argv, options] = deps.spawn.mock.calls[1]!;
    expect(program).toBe('/test/bwrap');
    expect(argv).toEqual(expect.arrayContaining(['--ro-bind', binary, '/analyzer', '--chdir', '/work', '--model=fixture-model']));
    expect(argv).not.toContain(profile);
    expect(options.env).not.toHaveProperty('BOTMUX_LARK_APP_ID');
    expect(options.env).not.toHaveProperty('BOTMUX_OWNER_OPEN_ID');
    expect(run.chunks.join('')).toBe('{"evidence":[]}');
    expect(argv.slice(argv.indexOf('--tools'), argv.indexOf('--tools') + 2)).toEqual(['--tools', '']);
    expect(argv).toEqual(expect.arrayContaining(['--strict-mcp-config', '{"mcpServers":{}}', '--no-session-persistence']));
    expect(options.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(token);
  });

  it.each([
    { cliId: 'traex' }, { cliId: 'opencode' }, { cliId: 'antigravity' },
    { wrapperCli: '/test/wrapper' }, { credentialsSourceDir: '/test/separate' }, { cliLaunchMode: 'forge-traex' },
    { codexProfile: 'alternate' }, { codexInstancePool: { enabled: false } },
    { readIsolation: true }, { cliConfigDir: undefined, existingAppServer: { endpoint: 'unix:///fixture/server.sock' } },
    { cliConfigDir: undefined, backendType: 'remote-runner' }, { cliConfigDir: undefined, backendType: 'riff' },
    { cliConfigDir: undefined, backendType: 'mojo' }, { cliConfigDir: undefined, backendType: 'orca' },
    { cliConfigDir: undefined, remoteRunner: {} }, { codexRpcInput: true },
  ])('rejects unsupported launch configuration before starting a CLI (%j)', overrides => {
    expect(() => analyzerFor(settings, fixture('codex', overrides as Partial<BotConfig>), root)).toThrow('isolated_cli_unsupported');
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

  it('offers an isolated Oncall Bot with a wrapper, loopback provider and proxy exceptions', () => {
    const { bot, dataDir, own } = isolatedFixture();
    mkdirSync(own, { recursive: true });
    const wrapper = join(root, 'wrapper');
    writeFileSync(wrapper, `#!/bin/sh\nexport CODEX_HOME="${own}"\nexec codex "$@"\n`, { mode: 0o700 });
    writeFileSync(join(own, 'config.toml'), [
      'model_provider = "bridge"',
      '[model_providers.bridge]',
      'name = "Bridge"',
      'base_url = "http://127.0.0.1:8080/v1"',
      'wire_api = "responses"',
      '[model_providers.bridge.auth]',
      'command = "/bin/echo"',
      'args = ["synthetic-token"]',
    ].join('\n'));
    vi.stubEnv('no_proxy', 'localhost,127.0.0.1');
    vi.stubEnv('NO_PROXY', 'localhost,127.0.0.1');
    const configured: BotConfig = { ...bot, cliPathOverride: wrapper, sandbox: 'oncall' };

    expect(supportsCurrentBotCli(configured, dataDir)).toBe(true);
    expect(deps.spawn).not.toHaveBeenCalled();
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
      await expect(analyzerFor(settings, bot, dataDir).analyze('Review', 'fixture evidence', signal))
        .rejects.toThrow(setup.endsWith('directory') ? 'isolated_cli_unsupported' : 'isolated_cli_login_required');
      expect(deps.spawn).not.toHaveBeenCalled();
    },
  );

  it('stops if an isolated Bot switches to shared auth during the capability probe', async () => {
    const { bot, dataDir, own } = isolatedFixture();
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'own' }));
    let current = bot;
    const probe = childReturning('{"models":[]}');
    deps.spawn.mockImplementationOnce(() => {
      current = { ...bot, codexAuthSync: 'shared' };
      return probe.child;
    });
    await expect(analyzerFor(settings, bot, dataDir, () => current).analyze('Review', 'fixture evidence', signal))
      .rejects.toThrow('authority_changed');
    expect(deps.spawn).toHaveBeenCalledTimes(1);
    expect(deps.spawn.mock.calls[0]![2].env.CODEX_HOME).toBe(own);
    expect(probe.chunks).toEqual([]);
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
    expect(() => analyzerFor(settings, bot, root)).toThrow('isolated_cli_unsupported');
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it('refuses a Claude profile with an API key helper before sending anything', async () => {
    writeFileSync(join(profile, 'settings.json'), '{"apiKeyHelper":"/fixture/helper"}');
    const probe = childReturning(claudeHelp);
    deps.spawn.mockReturnValueOnce(probe.child);
    await expect(analyzerFor(settings, fixture('claude-code'), root).analyze('Review', 'fixture evidence', signal))
      .rejects.toThrow('isolated_cli_unsupported');
    expect(deps.spawn).toHaveBeenCalledTimes(1);
    expect(probe.chunks).toEqual([]);
  });

  it.each(['HTTPS_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'NODE_OPTIONS', 'CLI_EXTRA_ARGS'])('keeps the isolated Claude restriction on %s', key => {
    vi.stubEnv(key, '/fixture/network');
    expect(() => analyzerFor(settings, fixture('claude-code'), root)).toThrow('isolated_cli_unsupported');
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it('expands the explicit home profile for Claude', async () => {
    writeFileSync(join(root, '.credentials.json'), JSON.stringify({ claudeAiOauth: { expiresAt: Date.now() + 360_000,
      accessToken: 'sk-ant-oat01-fixture' } }));
    deps.spawn.mockReturnValueOnce(childReturning(claudeHelp).child).mockReturnValueOnce(childReturning(claudeAnswer).child);
    await expect(analyzerFor(settings, fixture('claude-code', { cliConfigDir: '~' }), root).analyze('Review', 'fixture evidence', signal))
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
    await expect(analyzerFor(settings, bot, root).analyze('Review', 'fixture evidence', signal)).rejects.toThrow('isolated_cli_unsupported');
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
      .rejects.toThrow('isolated_cli_unsupported');
    expect(deps.spawn).toHaveBeenCalledTimes(1);
    expect(probe.chunks.join('')).toBe('');
    expect(run.chunks).toEqual([]);
  });

  it('rechecks effective session environment before handing data to the subprocess', async () => {
    const probe = childReturning(claudeHelp);
    deps.spawn.mockImplementationOnce(() => {
      vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'fixture.late.agent.identity');
      return probe.child;
    });
    await expect(analyzerFor(settings, fixture('claude-code'), root).analyze('Review', 'fixture evidence', signal))
      .rejects.toThrow('isolated_cli_unsupported');
    expect(deps.spawn).toHaveBeenCalledTimes(1);
    expect(probe.chunks.join('')).toBe('');
    expect(probe.credentials).toEqual([]);
  });

  it('preserves the explicit network policy before CLI selection', () => {
    expect(() => analyzerFor(settings, fixture('codex', { sandboxNetwork: false }), root)).toThrow('analyzer_network_policy_unsupported');
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it('does not send evidence to Claude when its help lacks the required tools guard', async () => {
    const probe = childReturning(claudeHelp.replace('--tools', ''));
    deps.spawn.mockReturnValueOnce(probe.child);
    await expect(analyzerFor(settings, fixture('claude-code'), root).analyze('Review', 'fixture evidence', signal))
      .rejects.toThrow('isolated_cli_no_tool_mode_unverified');
    expect(deps.spawn).toHaveBeenCalledTimes(1);
    expect(probe.chunks).toEqual([]);
  });

  it.each([
    [{ readIsolation: true }, 'isolated_cli_unsupported'],
    [{ sandboxNetwork: false }, 'analyzer_network_policy_unsupported'],
    [{ model: 'new-model' }, 'authority_changed'],
    [{ cliConfigDir: undefined, backendType: 'remote-runner' }, 'isolated_cli_unsupported'],
    [{ codexRpcInput: true }, 'isolated_cli_unsupported'],
    [{ backendType: 'tmux' }, 'authority_changed'],
  ] as const)('rechecks current Bot eligibility and identity after the CLI capability probe (%j)', async (updated, error) => {
    const { bot, dataDir, own } = isolatedFixture();
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, 'config.toml'), 'model = "fixture-model"');
    let current = bot;
    const probe = childReturning('{"models":[]}');
    const networkRun = childReturning(codexEvents);
    deps.spawn.mockImplementationOnce(() => {
      current = { ...bot, ...updated };
      return probe.child;
    }).mockReturnValueOnce(networkRun.child);
    await expect(analyzerFor(settings, bot, dataDir, () => current).analyze('Review', 'fixture evidence', signal)).rejects.toThrow(error);
    expect(deps.spawn).toHaveBeenCalledTimes(1);
    expect(probe.chunks.join('')).toBe('');
    expect(probe.credentials).toEqual([]);
    expect(networkRun.chunks).toEqual([]);
  });

  it('gives native CLI analysis more than 100 seconds, then aborts with analyzer_timeout', async () => {
    const bot = fixture('claude-code', { env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-fixture' } });
    const waiting = childReturning(claudeAnswer);
    waiting.child.stdin.removeAllListeners('finish');
    vi.useFakeTimers();
    try {
      let abortSignal!: AbortSignal;
      const launched = new Promise<void>(resolve => {
        deps.spawn.mockReturnValueOnce(childReturning(claudeHelp).child).mockImplementationOnce((_bin, _argv, options) => {
          abortSignal = options.signal;
          abortSignal.addEventListener('abort', () => waiting.child.emit('error', abortSignal.reason));
          resolve();
          return waiting.child;
        });
      });
      const result = analyzerFor(settings, bot, root).analyze('Review', 'fixture evidence', signal);
      const assertion = expect(result).rejects.toThrow('analyzer_timeout');
      await launched;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(abortSignal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(ANALYZER_TIMEOUT_MS - 120_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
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
