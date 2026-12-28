import { EventEmitter } from 'node:events';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { parse as parseToml } from 'smol-toml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotConfig } from '../src/bot-registry.js';
import { CONSTRAINED_CODEX_CONFIG } from '../src/services/constrained-invocation/codex-profile.js';
import { ANALYZER_TIMEOUT_MS, analyzerFor, currentBotCliUnavailableReason, supportsCurrentBotCli } from '../src/services/oncall-improvement/analyzer.js';
import { assertSandboxedLaunchUnchanged, prepareReviewSandbox } from '../src/services/oncall-improvement/bot-cli-drivers.js';
import { __resetKeychainProbeCache } from '../src/services/oncall-improvement/darwin-review.js';

const deps = vi.hoisted(() => ({ spawn: vi.fn(), security: vi.fn(), locate: vi.fn(), supports: vi.fn(), setuid: false, managedSettings: [] as string[] }));
const rpc = vi.hoisted(() => ({
  initialize: vi.fn(), request: vi.fn(), generateStructuredTurn: vi.fn(), forceClose: vi.fn(),
}));
vi.mock('../src/services/codex-app-threads.js', () => ({
  CodexAppServerProbe: class {
    initialize = rpc.initialize;
    request = rpc.request;
    generateStructuredTurn = rpc.generateStructuredTurn;
    forceClose = rpc.forceClose;
  },
}));
vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return { ...original, spawn: deps.spawn,
    spawnSync: (file: string, ...args: unknown[]) => file === '/usr/bin/security'
      ? deps.security(...args) : Reflect.apply(original.spawnSync, undefined, [file, ...args]) };
});
vi.mock('../src/services/cli-credential-source.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/cli-credential-source.js')>(),
  CLAUDE_MANAGED_SETTINGS_PATHS: deps.managedSettings,
}));
vi.mock('../src/core/system-bwrap.js', () => ({
  classifyBwrapNamespaceFailure: () => undefined,
  systemBwrapPath: () => '/test/bwrap', bwrapSupportsDisableUserns: deps.supports,
  bwrapUsernsSeal: () => ({
    setuid: deps.setuid,
    seal: deps.setuid ? 'seccomp' : (deps.supports() ? 'native' : 'seccomp'),
  }),
}));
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
const claudeHelp = '--print --tools --strict-mcp-config --mcp-config --setting-sources --settings --no-session-persistence '
  + '--disable-slash-commands --system-prompt --model --output-format --permission-mode --verbose';

function childReturning(value: string) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const seccomp = new PassThrough();
  const auth = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, stdio: [stdin, stdout, stderr, seccomp, null, auth], kill: vi.fn() });
  const chunks: string[] = [];
  const credentials: string[] = [];
  const filterChunks: Buffer[] = [];
  stdin.on('data', chunk => chunks.push(chunk.toString()));
  auth.on('data', chunk => credentials.push(chunk.toString()));
  seccomp.on('data', chunk => filterChunks.push(Buffer.from(chunk)));
  stdin.on('finish', () => {
    stdout.end(value);
    queueMicrotask(() => child.emit('close', 0));
  });
  return { child, chunks, credentials, filter: () => Buffer.concat(filterChunks) };
}

function writeTraeProtocol(args: string[], missingRequest?: string, missingField?: string) {
  const command = args.indexOf('generate-json-schema');
  expect(args.slice(command - 1)).toEqual([
    'app-server', 'generate-json-schema', '--experimental', '--out', '/work/protocol',
  ]);
  // Materialize the native export through /work's host bind.
  const workBind = args.findIndex((value, index) => value === '/work' && args[index - 2] === '--bind');
  expect(workBind).toBeGreaterThan(1);
  const protocol = join(args[workBind - 1]!, 'protocol', 'v2');
  mkdirSync(protocol, { recursive: true });
  for (const [name, fields] of [
    ['ThreadStartParams', ['ephemeral', 'environments', 'runtimeWorkspaceRoots', 'selectedCapabilityRoots']],
    ['TurnStartParams', ['environments', 'runtimeWorkspaceRoots']],
  ] as const) {
    const properties = Object.fromEntries(fields.filter(key => name !== missingRequest || key !== missingField)
      .map(key => [key, {}]));
    writeFileSync(join(protocol, `${name}.json`), JSON.stringify({ properties }));
  }
}

/** Assert the direct bwrap launch contract: no intermediate shell, filter on fd 3,
 * and the `--disable-userns`/`--unshare-user` pairing bwrap requires. */
function expectBwrapLaunch(call: unknown[], native: boolean, unshareUser?: boolean) {
  const [program, argv] = call as [string, string[]];
  expect(program).toBe('/test/bwrap');
  expect(argv.slice(0, 2)).toEqual(['--seccomp', '3']);
  const separator = argv.indexOf('--', 2);
  expect(separator).toBeGreaterThan(2);
  const options = argv.slice(2, separator);
  if (native) {
    expect(options).toContain('--unshare-user');
    expect(options).toContain('--disable-userns');
  } else {
    expect(options).not.toContain('--disable-userns');
    // The hand-built isolated analyzer args keep master's shape in the seccomp
    // fallback; the compileToBwrap review path keeps --unshare-user there.
    if (unshareUser === false) expect(options).not.toContain('--unshare-user');
    if (unshareUser === true) expect(options).toContain('--unshare-user');
  }
  return argv;
}

let root: string;
let reviewDataDir: string;
let profile: string;
let binary: string;
const signal = new AbortController().signal;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'oncall-native-cli-')));
  reviewDataDir = join(root, 'state', 'data');
  profile = join(root, 'own-profile');
  binary = join(root, 'native-cli');
  mkdirSync(profile);
  writeFileSync(join(profile, '.credentials.json'), JSON.stringify({ claudeAiOauth: {
    expiresAt: Date.now() + 360_000, accessToken: 'sk-ant-oat01-fixture',
  } }));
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
  deps.supports.mockReset().mockReturnValue(true);
  deps.setuid = false;
  rpc.initialize.mockReset().mockResolvedValue(undefined);
  rpc.request.mockReset();
  rpc.generateStructuredTurn.mockReset().mockResolvedValue(answer);
  rpc.forceClose.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function fixture(cliId: BotConfig['cliId'], overrides: Partial<BotConfig> = {}): BotConfig {
  return { larkAppId: 'cli_own', larkAppSecret: 'fixture', cliId,
    cliConfigDir: profile, model: 'fixture-model', ...overrides } as BotConfig;
}

describe.skipIf(process.platform !== 'linux')('current Bot analyzer', () => {
  it.each([true, false])('runs Claude with its own model and no-tools isolation (native disable-userns=%s)', async disableUserns => {
    deps.supports.mockReturnValue(disableUserns);
    const token = 'sk-ant-oat01-fixture';
    writeFileSync(join(profile, '.credentials.json'), JSON.stringify({ claudeAiOauth: { expiresAt: Date.now() + 360_000, accessToken: token } }));
    const run = childReturning(claudeAnswer);
    deps.spawn.mockReturnValueOnce(childReturning(claudeHelp).child).mockReturnValueOnce(run.child);
    const bot = fixture('claude-code', { env: { BOTMUX_LARK_APP_ID: 'cli_other', BOTMUX_OWNER_OPEN_ID: 'ou_other' } });

    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review only', '{"evidence":[]}', signal)).resolves.toBe(answer);
    expect(deps.locate).toHaveBeenCalledWith('claude', { PATH: process.env.PATH });
    expect(deps.spawn).toHaveBeenCalledTimes(2);
    const [program, argv, options] = deps.spawn.mock.calls[1]!;
    for (const call of deps.spawn.mock.calls) expectBwrapLaunch(call, disableUserns, true);
    expect(program).toBe('/test/bwrap');
    expect(argv).toEqual(expect.arrayContaining(['--ro-bind', binary, '--chdir', '/work', '--model=fixture-model']));
    expect(options.env.CLAUDE_CONFIG_DIR).toBe(profile);
    expect(options.env).not.toHaveProperty('BOTMUX_LARK_APP_ID');
    expect(options.env).not.toHaveProperty('BOTMUX_OWNER_OPEN_ID');
    expect(run.chunks.join('')).toBe('{"evidence":[]}');
    expect(argv.slice(argv.indexOf('--tools'), argv.indexOf('--tools') + 2)).toEqual(['--tools', '']);
    expect(argv).toEqual(expect.arrayContaining(['--strict-mcp-config', '{"mcpServers":{}}', '--no-session-persistence']));
    expect(options.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(token);
  });

  it.each([
    [{ cliId: 'opencode' }, 'isolated_cli_adapter'],
    [{ wrapperCli: '/test/wrapper' }, 'isolated_cli_native_required'],
    [{ credentialsSourceDir: '/test/separate' }, 'isolated_cli_custom_login'],
    [{ cliLaunchMode: 'forge-traex' }, 'isolated_cli_launch_config'],
    [{ codexProfile: 'alternate' }, 'isolated_cli_launch_config'],
    [{ codexInstancePool: { enabled: false } }, 'isolated_cli_launch_config'],
    [{ readIsolation: true }, 'isolated_cli_sandbox'],
    [{ cliConfigDir: undefined, existingAppServer: { endpoint: 'unix:///fixture/server.sock' } }, 'isolated_cli_backend'],
    [{ cliConfigDir: undefined, backendType: 'remote-runner' }, 'isolated_cli_backend'],
    [{ cliConfigDir: undefined, backendType: 'riff' }, 'isolated_cli_backend'],
    [{ cliConfigDir: undefined, backendType: 'mojo' }, 'isolated_cli_backend'],
    [{ cliConfigDir: undefined, backendType: 'orca' }, 'isolated_cli_backend'],
    [{ cliConfigDir: undefined, remoteRunner: {} }, 'isolated_cli_backend'],
    [{ codexRpcInput: true }, 'isolated_cli_backend'],
  ] as const)('reports why a launch configuration is unsupported (%j)', (overrides, reason) => {
    const bot = fixture('codex', overrides as Partial<BotConfig>);
    expect(currentBotCliUnavailableReason(bot, reviewDataDir)).toBe(reason);
    expect(() => analyzerFor(settings, bot, reviewDataDir)).toThrow(reason);
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it.each(['codex', 'claude-code', 'traex', 'qodercli', 'atomcode', 'pi'] as const)(
    'makes the configured %s executable eligible without running it in Dashboard status', cliId => {
      const bot = fixture(cliId, { cliPathOverride: binary });
      expect(supportsCurrentBotCli(bot, reviewDataDir)).toBe(true);
      expect(deps.spawn).not.toHaveBeenCalled();
    });

  it('does not fall back to another executable when the configured CLI is missing', () => {
    deps.locate.mockReturnValue(null);
    expect(currentBotCliUnavailableReason(fixture('qodercli'), reviewDataDir)).toBe('isolated_cli_unavailable');
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it.each([
    { cli: 'qodercli', help: '--permission-mode --tools --no-session-persistence --strict-mcp-config --output-format --system-prompt --print --model',
      output: claudeAnswer, flags: ['--tools', '', '--strict-mcp-config', '--no-session-persistence'], stdin: 'fixture evidence' },
    { cli: 'atomcode', help: '--ephemeral --no-tools --no-telemetry --dev --output-format --prompt-file --model',
      output: [JSON.stringify({ type: 'run.started', schema_version: 1 }), JSON.stringify({ type: 'message.delta', text: answer }),
        JSON.stringify({ type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, tool_calls: 0 })].join('\n'),
      flags: ['--ephemeral', '--no-tools', '--prompt-file', '--file', '5'], stdin: '' },
    { cli: 'pi', help: '--print --mode --no-tools --no-extensions --no-skills --no-prompt-templates --no-themes --no-context-files --no-session --offline --system-prompt --model',
      output: [JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: answer }] } }),
        JSON.stringify({ type: 'agent_end' })].join('\n'),
      flags: ['--no-tools', '--no-extensions', '--no-session'], stdin: 'fixture evidence' },
  ] as const)('runs $cli only after its own flags are verified inside bwrap', async ({ cli, help, output, flags, stdin }) => {
    const probe = childReturning(help);
    const run = childReturning(output);
    deps.spawn.mockReturnValueOnce(probe.child).mockReturnValueOnce(run.child);
    const bot = fixture(cli, { cliPathOverride: binary });
    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review', 'fixture evidence', signal)).resolves.toBe(answer);
    expect(deps.spawn.mock.calls[0]![0]).toBe('/test/bwrap');
    expect(deps.spawn.mock.calls[0]![1]).toEqual(expect.arrayContaining([binary, '--help']));
    expect(deps.spawn.mock.calls[1]![0]).toBe('/test/bwrap');
    expect(deps.spawn.mock.calls[1]![1]).toEqual(expect.arrayContaining([...flags, '--model=fixture-model']));
    for (const call of deps.spawn.mock.calls) expectBwrapLaunch(call, true);
    expect(probe.chunks).toEqual([]);
    expect(run.chunks.join('')).toBe(stdin);
    expect(run.credentials.join('')).toBe(cli === 'atomcode' ? 'Review\n\nfixture evidence' : '');
  });

  it('refuses potential tools when only a longer, unrelated flag is listed', async () => {
    const probe = childReturning(claudeHelp.replace('--tools', '--tools-config'));
    deps.spawn.mockReturnValueOnce(probe.child);
    await expect(analyzerFor(settings, fixture('claude-code'), reviewDataDir).analyze('Review', 'fixture evidence', signal))
      .rejects.toThrow('isolated_cli_no_tool_mode_unverified');
    expect(deps.spawn).toHaveBeenCalledTimes(1);
    expect(probe.chunks).toEqual([]);
  });

  it('refuses inaccessible or unadvertised TraeX app-server isolation before model startup', async () => {
    const probe = childReturning('');
    deps.spawn.mockReturnValueOnce(probe.child);
    await expect(analyzerFor(settings, fixture('traex'), reviewDataDir).analyze('Review', 'fixture evidence', signal))
      .rejects.toThrow('isolated_cli_no_tool_mode_unverified');
    expect(deps.spawn).toHaveBeenCalledTimes(1);
    expect(deps.spawn.mock.calls[0]![0]).toBe('/test/bwrap');
    expect(deps.spawn.mock.calls[0]![1]).toEqual(expect.arrayContaining(['app-server', 'generate-json-schema', '--experimental']));
    expectBwrapLaunch(deps.spawn.mock.calls[0]!, true);
    expect(probe.chunks).toEqual([]);
  });

  it.each([
    ['ThreadStartParams', 'ephemeral'],
    ['ThreadStartParams', 'environments'],
    ['ThreadStartParams', 'runtimeWorkspaceRoots'],
    ['ThreadStartParams', 'selectedCapabilityRoots'],
    ['TurnStartParams', 'environments'],
    ['TurnStartParams', 'runtimeWorkspaceRoots'],
    [null, null],
  ])('requires experimental TRAE isolation fields before model startup (missing %s.%s)', async (request, field) => {
    const probe = childReturning('');
    deps.spawn.mockImplementationOnce((_bin: string, args: string[]) => {
      writeTraeProtocol(args, request ?? undefined, field ?? undefined);
      return probe.child;
    }).mockImplementationOnce(() => { throw new Error('fixture-model-catalog-startup'); });
    const result = analyzerFor(settings, fixture('traex'), reviewDataDir).analyze('Review', 'fixture evidence', signal);
    await expect(result).rejects.toThrow(request === null
      ? 'fixture-model-catalog-startup' : 'isolated_cli_no_tool_mode_unverified');
    expect(deps.spawn).toHaveBeenCalledTimes(request === null ? 2 : 1);
    expectBwrapLaunch(deps.spawn.mock.calls[0]!, true);
    expect(probe.chunks).toEqual([]);
  });

  function prepareAppServerReview(cliId: 'traex' | 'codex', started: unknown = {
    thread: { id: 'review-thread', ephemeral: true }, model: 'fixture-model',
    instructionSources: [], runtimeWorkspaceRoots: [],
  }) {
    if (cliId === 'traex') {
      deps.spawn.mockImplementationOnce((_bin: string, args: string[]) => {
        writeTraeProtocol(args);
        return childReturning('').child;
      });
    }
    deps.spawn.mockReturnValueOnce(childReturning(JSON.stringify({ models: [{
      slug: 'fixture-model', apply_patch_tool_type: 'freeform', experimental_supported_tools: ['shell'],
    }] })).child);
    rpc.request.mockImplementation(async (method: string) => {
      if (method === 'configRequirements/read') return { requirements: null };
      if (method === 'config/read') return { config: { mcp_servers: { configured: { command: '/fixture/mcp' } } } };
      if (method === 'thread/start') return started;
      throw new Error(`Unexpected review RPC: ${method}`);
    });
    return fixture(cliId, { env: cliId === 'traex' ? { TRAE_HOME: profile } : { CODEX_HOME: profile }, sandbox: 'off' });
  }

  it.each(['traex', 'codex'] as const)('starts a guarded %s review with its native thread config', async cliId => {
    const bot = prepareAppServerReview(cliId);
    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review only', 'fixture evidence', signal))
      .resolves.toBe(answer);

    expect(rpc.initialize).toHaveBeenCalledTimes(1);
    const starts = rpc.request.mock.calls.filter(([method]) => method === 'thread/start');
    expect(starts).toHaveLength(1);
    const params = starts[0]![1];
    expect(params).toMatchObject({
      ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only', model: 'fixture-model',
      runtimeWorkspaceRoots: [], selectedCapabilityRoots: [], environments: [], dynamicTools: null,
      baseInstructions: 'Review only', developerInstructions: '',
    });
    const { cli_auth_credentials_store: _authStore, ...expectedConfig } = parseToml(CONSTRAINED_CODEX_CONFIG);
    if (cliId === 'traex') {
      delete expectedConfig.agents;
      expect(params.config).not.toHaveProperty('agents');
    } else {
      expect(params.config.agents).toEqual({ enabled: false });
    }
    expect(params.config).toEqual({ ...expectedConfig,
      mcp_servers: { configured: { enabled: false } }, model_catalog_json: expect.any(String),
    });
    expect(params.config.features).toMatchObject({ multi_agent: false, multi_agent_v2: false, shell_tool: false });
    expect(params.config.tools).toEqual({ update_plan: { enabled: false }, experimental_request_user_input: { enabled: false } });
    // The final boolean enables the RPC client's runtime no-tools guard.
    expect(rpc.generateStructuredTurn).toHaveBeenCalledExactlyOnceWith('review-thread',
      [{ type: 'text', text: 'fixture evidence', text_elements: [] }], undefined, undefined, true, expect.any(Number));
    expect(rpc.forceClose).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['missing thread id', { thread: { ephemeral: true } }],
    ['non-string thread id', { thread: { id: 7, ephemeral: true } }],
    ['persistent thread', { thread: { id: 'review-thread', ephemeral: false } }],
    ['missing ephemeral confirmation', { thread: { id: 'review-thread' } }],
    ['wrong model', { model: 'unexpected-model' }],
    ['missing instruction sources', { instructionSources: undefined }],
    ['inherited instructions', { instructionSources: [{ path: '/fixture/AGENTS.md' }] }],
    ['missing runtime roots', { runtimeWorkspaceRoots: undefined }],
    ['active runtime root', { runtimeWorkspaceRoots: ['/fixture/project'] }],
  ])('rejects a TRAE runtime with %s before sending evidence', async (_name, overrides) => {
    const bot = prepareAppServerReview('traex', {
      thread: { id: 'review-thread', ephemeral: true }, model: 'fixture-model',
      instructionSources: [], runtimeWorkspaceRoots: [], ...overrides,
    });
    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review only', 'fixture evidence', signal))
      .rejects.toThrow('isolated_cli_no_tool_mode_unverified');
    expect(rpc.request.mock.calls.filter(([method]) => method === 'thread/start')).toHaveLength(1);
    expect(rpc.generateStructuredTurn).not.toHaveBeenCalled();
    expect(rpc.forceClose).toHaveBeenCalledTimes(1);
  });

  it('aborts TraeX with authority_changed when the binary changes during protocol probe', async () => {
    const bot = fixture('traex', { env: { TRAE_HOME: profile } });
    deps.spawn.mockImplementationOnce((_bin: string, args: string[]) => {
      writeTraeProtocol(args);
      writeFileSync(binary, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x01, 0x02]));
      return childReturning('').child;
    });
    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review only', 'fixture evidence', signal))
      .rejects.toThrow('authority_changed');
    expect(deps.spawn).toHaveBeenCalledTimes(1);
    expect(rpc.initialize).not.toHaveBeenCalled();
  });

  it('aborts TraeX with authority_changed when traecli.toml changes during protocol or model catalog probe', async () => {
    const configPath = join(profile, 'traecli.toml');
    writeFileSync(configPath, 'model = "fixture-model"\n');
    const bot = fixture('traex', { env: { TRAE_HOME: profile } });

    deps.spawn.mockImplementationOnce((_bin: string, args: string[]) => {
      writeTraeProtocol(args);
      return childReturning('').child;
    }).mockImplementationOnce(() => {
      writeFileSync(configPath, 'model = "tampered-model"\n');
      return childReturning(JSON.stringify({ models: [{ slug: 'fixture-model' }] })).child;
    });

    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review only', 'fixture evidence', signal))
      .rejects.toThrow('authority_changed');
    expect(deps.spawn).toHaveBeenCalledTimes(2);
    expect(rpc.initialize).not.toHaveBeenCalled();
    expect(rpc.generateStructuredTurn).not.toHaveBeenCalled();
  });

  it('isolates TraeX probe/catalog workdirs from app-server work and binds models.json read-only outside /work', async () => {
    const bot = prepareAppServerReview('traex');
    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review only', 'fixture evidence', signal))
      .resolves.toBe(answer);

    expect(deps.spawn).toHaveBeenCalledTimes(2);
    const protocolArgs = deps.spawn.mock.calls[0]![1] as string[];
    const catalogArgs = deps.spawn.mock.calls[1]![1] as string[];
    const workOf = (argv: string[]) => argv[argv.findIndex((value, index) => value === '/work' && argv[index - 2] === '--bind') - 1];
    expect(workOf(protocolArgs)).not.toBe(workOf(catalogArgs));

    const starts = rpc.request.mock.calls.filter(([method]) => method === 'thread/start');
    const catalogPath = starts[0]![1].config.model_catalog_json as string;
    expect(catalogPath).not.toBe('/work/models.json');
    expect(catalogPath.endsWith('/models.json')).toBe(true);
  });

  it('surfaces isolated_cli_unsupported for TraeX when sandboxPaths.deny overlaps the profile', async () => {
    const bot = fixture('traex', {
      env: { TRAE_HOME: profile },
      sandboxPaths: { deny: [join(profile, 'nonexistent-secret.toml')] },
    });
    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review only', 'fixture evidence', signal))
      .rejects.toThrow('isolated_cli_unsupported');
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it('reports the unsupported platform before checking the executable', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      expect(currentBotCliUnavailableReason(fixture('codex'), reviewDataDir)).toBe('isolated_cli_platform');
      expect(() => analyzerFor(settings, fixture('codex'), reviewDataDir)).toThrow('isolated_cli_platform');
    } finally { Object.defineProperty(process, 'platform', platform); }
    expect(deps.locate).not.toHaveBeenCalled();
  });

  it('reports the first blocker when a wrapper also has an active proxy', () => {
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.example.test');
    expect(currentBotCliUnavailableReason(fixture('codex', { wrapperCli: '/test/wrapper' }), reviewDataDir))
      .toBe('isolated_cli_native_required');
  });

  it('accepts a configured shell wrapper for both Codex and Claude', () => {
    writeFileSync(binary, '#!/bin/sh\nexec /bin/false "$@"\n');
    for (const cliId of ['codex', 'claude-code'] as const) {
      expect(currentBotCliUnavailableReason(fixture(cliId, { cliPathOverride: binary }), reviewDataDir)).toBeUndefined();
    }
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
      const reason = setup.endsWith('directory') ? 'isolated_cli_profile_unreadable' : 'isolated_cli_isolated_login_required';
      expect(currentBotCliUnavailableReason(bot, dataDir)).toBe(reason);
      await expect(analyzerFor(settings, bot, dataDir).analyze('Review', 'fixture evidence', signal)).rejects.toThrow(reason);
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

  it.each([undefined, 'tmux', 'herdr', 'zellij', 'zmx', 'hc'] as const)('keeps verified local native backend %s available', backendType => {
    expect(() => analyzerFor(settings, fixture('codex', { cliConfigDir: undefined, backendType }), reviewDataDir)).not.toThrow();
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it('does not fall back to native Claude OAuth for a Bot configured with Bedrock', () => {
    const bot = fixture('claude-code', { env: { CLAUDE_CODE_USE_BEDROCK: '1' } });
    expect(() => analyzerFor(settings, bot, reviewDataDir)).toThrow('isolated_cli_custom_login');
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it('resolves a Claude helper once on the host only after inspection, before sandboxing evidence', async () => {
    const helper = 'printf fixture-key';
    writeFileSync(join(profile, 'settings.json'), JSON.stringify({ apiKeyHelper: helper }));
    rmSync(join(profile, '.credentials.json'));
    const bot = fixture('claude-code');
    expect(currentBotCliUnavailableReason(bot, reviewDataDir)).toBeUndefined();
    expect(deps.spawn).not.toHaveBeenCalled();
    const probe = childReturning(claudeHelp);
    const key = childReturning('fixture-key\n');
    const run = childReturning(claudeAnswer);
    deps.spawn.mockImplementationOnce((_bin, argv) => {
      const copy = argv[argv.indexOf(profile) - 1];
      expect(readFileSync(join(copy, 'settings.json'), 'utf8')).not.toContain(helper);
      return probe.child;
    }).mockReturnValueOnce(key.child).mockImplementationOnce((_bin, argv) => {
      const copy = argv[argv.indexOf(profile) - 1];
      const settings = JSON.parse(readFileSync(join(copy, 'settings.json'), 'utf8'));
      expect(settings.env.ANTHROPIC_API_KEY).toBe('fixture-key');
      expect(settings).not.toHaveProperty('apiKeyHelper');
      return run.child;
    });
    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review', 'evidence', signal)).resolves.toBe(answer);
    expect(deps.spawn).toHaveBeenCalledTimes(3);
    expect(deps.spawn.mock.calls[1].slice(0, 2)).toEqual(['/bin/sh', ['-c', helper]]);
    expect(key.chunks).toEqual([]);
    expect(run.chunks.join('')).toBe('evidence');
  });

  it('rechecks the profile after a slow helper before sending any evidence', async () => {
    const path = join(profile, 'settings.json');
    writeFileSync(path, '{"apiKeyHelper":"printf old"}');
    const helper = childReturning('old');
    helper.child.stdin.on('finish', () => writeFileSync(path, '{"apiKeyHelper":"printf new"}'));
    deps.spawn.mockReturnValueOnce(childReturning(claudeHelp).child).mockReturnValueOnce(helper.child);
    await expect(analyzerFor(settings, fixture('claude-code'), reviewDataDir).analyze('Review', 'evidence', signal))
      .rejects.toThrow('authority_changed');
    expect(deps.spawn).toHaveBeenCalledTimes(2);
  });

  it.each(['', 'secret\nsecond', 'secret\0', 'x'.repeat(65537), 'failure'])(
    'fails closed on invalid helper output %# without reporting secrets', async output => {
      writeFileSync(join(profile, 'settings.json'), JSON.stringify({ apiKeyHelper: '/fixture/helper' }));
      const key = childReturning(output);
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      deps.spawn.mockReturnValueOnce(childReturning(claudeHelp).child).mockImplementationOnce(() => {
        key.child.stdin.prependListener('finish', () => {
          key.child.stderr.write('bwrap: Unknown option --secret\n');
          if (output === 'failure') key.child.emit('close', 1);
        });
        return key.child;
      });
      try {
        await expect(analyzerFor(settings, fixture('claude-code'), reviewDataDir).analyze('Review', 'input', signal))
          .rejects.toThrow(/^isolated_cli_login_required$/);
        expect(log).not.toHaveBeenCalled();
        expect(deps.spawn).toHaveBeenCalledTimes(2);
      } finally { log.mockRestore(); }
    });

  it.each(['settings.json', 'settings.local.json', 'managed-settings.json'])('never executes helpers from %s outside the profile', file => {
    mkdirSync(join(root, '.claude'));
    const path = join(root, '.claude', file);
    writeFileSync(path, '{"apiKeyHelper":"printf forbidden"}');
    if (file === 'managed-settings.json') deps.managedSettings.push(path);
    expect(currentBotCliUnavailableReason(fixture('claude-code', { workingDir: root }), reviewDataDir))
      .toBe('isolated_cli_custom_login');
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it.each([false, true])('isolates agy, streams one long turn and rejects even a denied tool event (unified=%s)', async unified => {
    const bot = fixture('antigravity');
    const gemini = join(root, '.gemini');
    const dir = join(gemini, 'antigravity-cli');
    mkdirSync(dir, { recursive: true });
    expect(currentBotCliUnavailableReason(bot, reviewDataDir)).toBe('isolated_cli_login_required');
    const token = 'antigravity-oauth-token' + (unified ? '-unified' : '');
    if (unified) writeFileSync(join(dir, token + '-session'), '');
    writeFileSync(join(dir, token), JSON.stringify({ token: { access_token: 'fixture' } }));
    expect(currentBotCliUnavailableReason(bot, reviewDataDir)).toBeUndefined();
    const help = '--input-format --no-server --disable-slash-commands --print --output-format --print-timeout --model';
    const ok = JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: answer } });
    const input = '长'.repeat(50000) + '\n{"event":"user"}';
    for (const tool of [false, true]) {
      const probe = childReturning('');
      probe.child.stderr.write(help);
      const run = childReturning((tool ? '{"event":"step_update","step_update":{"step_type":"tool"}}\n' : '') + ok);
      deps.spawn.mockReturnValueOnce(probe.child).mockImplementationOnce((_bin, argv) => {
        const copy = argv[argv.indexOf(gemini) - 1];
        const cfg = (name: string) => JSON.parse(readFileSync(join(copy, 'config', name), 'utf8'));
        expect(cfg('mcp_config.json')).toEqual({ mcpServers: {} });
        const rule = cfg('hooks.json').botmux.PreToolUse[0];
        expect(rule.matcher).toBe('*');
        expect(rule.hooks[0].command).toContain('"decision":"deny"');
        expect(argv).toContain(join(gemini, 'config', 'hooks.json'));
        expect(argv).not.toContain(input);
        expect(argv).toContain('fixture-model');
        return run.child;
      });
      const result = analyzerFor(settings, bot, reviewDataDir).analyze('Review', input, signal);
      if (tool) await expect(result).rejects.toThrow('analyzer_tool_call');
      else await expect(result).resolves.toBe(answer);
      expect(JSON.parse(run.chunks.join('')).message.content).toBe('Review\n\n' + input);
      expect(run.filter().length).toBeGreaterThan(0);
    }
  });

  it.each(['NODE_EXTRA_CA_CERTS', 'NODE_OPTIONS', 'CLI_EXTRA_ARGS'])(
    'refuses and explains the effective Claude %s override', key => {
      vi.stubEnv('NO_PROXY', 'localhost');
      vi.stubEnv(key, '/fixture/network');
      const reason = 'isolated_cli_environment';
      const bot = fixture('claude-code');
      expect(currentBotCliUnavailableReason(bot, reviewDataDir)).toBe(reason);
      expect(() => analyzerFor(settings, bot, reviewDataDir)).toThrow(reason);
      expect(deps.spawn).not.toHaveBeenCalled();
    },
  );

  it.each(['no_proxy', 'NO_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'])('allows Claude with %s', key => {
    vi.stubEnv(key, 'localhost,127.0.0.1');
    expect(currentBotCliUnavailableReason(fixture('claude-code'), reviewDataDir)).toBeUndefined();
  });

  it('diagnoses invalid Codex configuration before launching the sandboxed review', async () => {
    const { bot, dataDir, own } = isolatedFixture();
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, 'config.toml'), 'model_provider = [');
    expect(currentBotCliUnavailableReason(bot, dataDir)).toBe('isolated_cli_profile_unreadable');
    await expect(analyzerFor(settings, bot, dataDir).analyze('Review', 'fixture evidence', signal))
      .rejects.toThrow('isolated_cli_profile_unreadable');
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it('expands the explicit home profile for Claude', async () => {
    writeFileSync(join(root, '.credentials.json'), JSON.stringify({ claudeAiOauth: { expiresAt: Date.now() + 360_000,
      accessToken: 'sk-ant-oat01-fixture' } }));
    deps.spawn.mockReturnValueOnce(childReturning(claudeHelp).child).mockReturnValueOnce(childReturning(claudeAnswer).child);
    await expect(analyzerFor(settings, fixture('claude-code', { cliConfigDir: '~' }), reviewDataDir).analyze('Review', 'fixture evidence', signal))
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
    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review', 'fixture evidence', signal)).rejects.toThrow('isolated_cli_custom_login');
    expect(deps.spawn).not.toHaveBeenCalled();
    expect(probe.chunks).toEqual([]);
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
    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review', 'fixture evidence', signal))
      .rejects.toThrow('isolated_cli_custom_login');
    expect(deps.spawn).not.toHaveBeenCalled();
    expect(probe.chunks).toEqual([]);
    expect(run.chunks).toEqual([]);
  });

  it('rechecks effective session environment before handing data to the subprocess', async () => {
    const probe = childReturning(claudeHelp);
    deps.spawn.mockImplementationOnce(() => {
      vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'fixture.late.agent.identity');
      return probe.child;
    });
    await expect(analyzerFor(settings, fixture('claude-code'), reviewDataDir).analyze('Review', 'fixture evidence', signal))
      .rejects.toThrow('authority_changed');
    expect(deps.spawn).toHaveBeenCalledTimes(1);
    expect(probe.chunks.join('')).toBe('');
    expect(probe.credentials).toEqual([]);
  });

  it('preserves the explicit network policy before CLI selection', () => {
    expect(() => analyzerFor(settings, fixture('codex', { sandboxNetwork: false }), reviewDataDir)).toThrow('analyzer_network_policy_unsupported');
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it('does not send evidence to Claude when its help lacks the required tools guard', async () => {
    const probe = childReturning(claudeHelp.replace('--tools', ''));
    deps.spawn.mockReturnValueOnce(probe.child);
    await expect(analyzerFor(settings, fixture('claude-code'), reviewDataDir).analyze('Review', 'fixture evidence', signal))
      .rejects.toThrow('isolated_cli_no_tool_mode_unverified');
    expect(deps.spawn).toHaveBeenCalledTimes(1);
    expect(probe.chunks).toEqual([]);
  });

  it.each([
    [{ readIsolation: true }, 'isolated_cli_sandbox'],
    [{ sandboxNetwork: false }, 'analyzer_network_policy_unsupported'],
    [{ model: 'new-model' }, 'authority_changed'],
    [{ cliConfigDir: undefined, backendType: 'remote-runner' }, 'isolated_cli_backend'],
    [{ codexRpcInput: true }, 'isolated_cli_backend'],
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
          abortSignal.addEventListener('abort', () => waiting.child.emit('close', null));
          resolve();
          return waiting.child;
        });
      });
      const result = analyzerFor(settings, bot, reviewDataDir).analyze('Review', 'fixture evidence', signal);
      const assertion = result.then(
        () => { throw new Error('expected analyzer_timeout'); },
        error => { expect(error).toBeInstanceOf(Error); expect(error.message).toBe('analyzer_timeout'); },
      );
      await launched;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(abortSignal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(ANALYZER_TIMEOUT_MS - 120_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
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
    await expect(analyzerFor({ kind: 'isolated-cli' }, fixture('codex'), root).analyze('Review', 'fixture evidence', signal))
      .rejects.toThrow('isolated_cli_login_conflict');
    expect(deps.spawn).toHaveBeenCalledTimes(1);
    expect(probe.chunks.join('')).toBe('');
    expect(run.chunks).toEqual([]);
  });

  it.each([true, false])('leaves the existing isolated mode on its default model (native disable-userns=%s)', async disableUserns => {
    deps.supports.mockReturnValue(disableUserns);
    writeFileSync(join(profile, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture-key' }));
    const run = childReturning(codexEvents);
    deps.spawn.mockReturnValueOnce(childReturning(codexHelp.replace('--model', '')).child)
      .mockReturnValueOnce(run.child);
    await expect(analyzerFor({ kind: 'isolated-cli' }, fixture('codex'), root).analyze('Review', 'fixture evidence', signal))
      .resolves.toBe(answer);
    for (const call of deps.spawn.mock.calls) expectBwrapLaunch(call, disableUserns, false);
    expect(deps.spawn.mock.calls[1]![1]).toEqual(expect.arrayContaining(['--file', '5']));
    expect(run.credentials.join('')).toContain('fixture-key');
    expect(deps.spawn.mock.calls[1]![1]).not.toContain('--model=fixture-model');
  });
});

describe('macOS current Bot analyzer', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    const native = Buffer.alloc(8192);
    native.writeUInt32BE(0xcffaedfe);
    writeFileSync(binary, native);
    vi.stubEnv('GEMINI_CONFIG_DIR', undefined);
    __resetKeychainProbeCache();
    deps.security.mockReset();
  });
  afterEach(() => {
    __resetKeychainProbeCache();
    Object.defineProperty(process, 'platform', platform);
  });

  it('looks up the Bot default Claude service and account in its effective home', async () => {
    const home = join(root, 'bot-home');
    const user = 'bot-review';
    const token = 'sk-ant-oat01-bot-account';
    mkdirSync(join(home, '.claude'), { recursive: true });
    const bot = fixture('claude-code', { cliConfigDir: undefined, env: { HOME: home, USER: user } });
    deps.security.mockReturnValue({ status: 0, stdout: Buffer.from(JSON.stringify({
      claudeAiOauth: { expiresAt: Date.now() + 360_000, accessToken: token },
    })) });
    deps.spawn.mockReturnValueOnce(childReturning(claudeHelp).child).mockReturnValueOnce(childReturning(claudeAnswer).child);

    expect(currentBotCliUnavailableReason(bot, reviewDataDir)).toBeUndefined();
    expect(deps.security).toHaveBeenNthCalledWith(1,
      ['find-generic-password', '-s', 'Claude Code-credentials', '-a', user],
      expect.objectContaining({ env: expect.objectContaining({ HOME: home, USER: user }) }));
    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review', 'fixture evidence', signal)).resolves.toBe(answer);
    expect(deps.security).toHaveBeenNthCalledWith(2,
      ['find-generic-password', '-s', 'Claude Code-credentials', '-a', user, '-w'],
      expect.objectContaining({ env: expect.objectContaining({ HOME: home, USER: user }) }));
    expect(deps.spawn.mock.calls[1]?.[2].env).toMatchObject({
      CLAUDE_CODE_OAUTH_TOKEN: token,
      SSL_CERT_FILE: '/private/etc/ssl/cert.pem',
    });
    const claudeSeatbelt = deps.spawn.mock.calls[1]?.[1][deps.spawn.mock.calls[1]?.[1].indexOf('-p') + 1] as string;
    expect(claudeSeatbelt).toContain('(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.securityd.xpc") (global-name "com.apple.SecurityServer"))');
  });

  it.each([
    { status: 1 },
    { status: 36 },
    { status: null, error: new Error('ETIMEDOUT') },
  ])('rejects an unreadable Claude Keychain entry even with a usable profile file (%j)', async result => {
    const bot = fixture('claude-code');
    deps.security.mockReturnValue(result);
    expect(currentBotCliUnavailableReason(bot, reviewDataDir)).toBe('isolated_cli_login_required');
    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review', 'fixture evidence', signal))
      .rejects.toThrow('isolated_cli_login_required');
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it('uses the Claude profile file when the Keychain item is absent', async () => {
    const bot = fixture('claude-code');
    deps.security.mockReturnValue({ status: 44 });
    deps.spawn.mockReturnValueOnce(childReturning(claudeHelp).child).mockReturnValueOnce(childReturning(claudeAnswer).child);

    expect(currentBotCliUnavailableReason(bot, reviewDataDir)).toBeUndefined();
    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review', 'fixture evidence', signal)).resolves.toBe(answer);
    expect(deps.spawn.mock.calls[1]?.[2].env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-fixture' });
  });

  it('uses the effective Codex API key in the isolated default-provider profile', async () => {
    const key = 'fixture-effective-api-key';
    const bot = fixture('codex', { sandbox: 'off', env: { CODEX_HOME: profile, OPENAI_API_KEY: key } });
    let launch: { auth: unknown; env: NodeJS.ProcessEnv; profile: string; args: string[] } | undefined;
    deps.spawn.mockImplementationOnce((_file, args, { env }) => {
      launch = { auth: JSON.parse(readFileSync(join(env.CODEX_HOME, 'auth.json'), 'utf8')), env, profile: env.CODEX_HOME, args };
      return childReturning('invalid model catalog').child;
    });

    expect(currentBotCliUnavailableReason(bot, reviewDataDir)).toBeUndefined();
    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review', 'fixture evidence', signal)).rejects.toBeInstanceOf(SyntaxError);
    expect(launch?.auth).toMatchObject({ auth_mode: 'apikey', OPENAI_API_KEY: key });
    expect(launch?.env).not.toHaveProperty('OPENAI_API_KEY');
    expect(launch?.env).toMatchObject({ SSL_CERT_FILE: '/private/etc/ssl/cert.pem' });
    const codexSeatbelt = launch?.args[launch.args.indexOf('-p') + 1] as string;
    expect(codexSeatbelt).toContain('(deny process-exec)');
    expect(codexSeatbelt).toContain('(allow process-exec (literal (param "REVIEW_BIN")))');
    expect(codexSeatbelt).toContain('(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.securityd.xpc") (global-name "com.apple.SecurityServer"))');
    expect(launch?.profile).not.toBe(profile);
  });

  it.each([
    { auth_mode: 'apikey', OPENAI_API_KEY: 'fixture-stored-key' },
    { auth_mode: 'chatgpt', tokens: { access_token: 'fixture-access', id_token: 'fixture-id' } },
  ])('rejects a Codex environment key that conflicts with the stored login (%j)', async stored => {
    writeFileSync(join(profile, 'auth.json'), JSON.stringify(stored));
    const bot = fixture('codex', { sandbox: 'off', env: { CODEX_HOME: profile, OPENAI_API_KEY: 'fixture-env-key' } });
    expect(currentBotCliUnavailableReason(bot, reviewDataDir)).toBe('isolated_cli_login_conflict');
    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review', 'fixture evidence', signal))
      .rejects.toThrow('isolated_cli_login_conflict');
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  const agyHelp = '--input-format --no-server --disable-slash-commands --output-format --print-timeout --print --model';
  const agyOk = JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: answer } });
  const encodeGoKeyring = (obj: unknown) =>
    Buffer.from('go-keyring-base64:' + Buffer.from(JSON.stringify(obj), 'utf8').toString('base64') + '\n', 'utf8');

  function agyProbeChild(help = agyHelp) {
    const probe = childReturning('');
    probe.child.stderr.write(help);
    return probe;
  }

  function writeAgyFile(home: string, name: string, content: string | Buffer, mode = 0o600) {
    const dir = join(home, '.gemini', 'antigravity-cli');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, name);
    writeFileSync(file, content, { mode });
    chmodSync(file, mode);
    return file;
  }

  it('runs macOS antigravity from Keychain go-keyring-base64 credentials inside Seatbelt without hooks.json', async () => {
    const home = join(root, 'agy-home');
    const user = 'agy-reviewer';
    mkdirSync(home, { mode: 0o700 });
    const payload = { token: { access_token: 'agy-access-fixture', refresh_token: 'agy-refresh-fixture' }, auth_method: 'consumer' };
    const bot = fixture('antigravity', { cliConfigDir: undefined, env: { HOME: home, USER: user, BOTMUX_LARK_APP_ID: 'cli_other', BOTMUX_OWNER_OPEN_ID: 'ou_other' } });
    deps.security.mockReturnValue({ status: 0, stdout: encodeGoKeyring(payload) });

    const probe = agyProbeChild();
    const run = childReturning(agyOk);
    let capturedRun: { args: string[]; env: NodeJS.ProcessEnv; token: string; tokenMode: number; mcp: unknown; hasHooks: boolean } | undefined;
    let probeEnv: NodeJS.ProcessEnv | undefined;
    let probeHasToken = false;
    deps.spawn
      .mockImplementationOnce((_bin, _args, { env }) => {
        probeEnv = env;
        try { readFileSync(join(env.HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')); probeHasToken = true; }
        catch { probeHasToken = false; }
        return probe.child;
      })
      .mockImplementationOnce((_bin, args, { env }) => {
        const geminiDir = join(env.HOME, '.gemini');
        const tokenFile = join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token');
        let hasHooks = true;
        try { readFileSync(join(geminiDir, 'config', 'hooks.json')); } catch { hasHooks = false; }
        capturedRun = {
          args,
          env,
          token: readFileSync(tokenFile, 'utf8'),
          tokenMode: statSync(tokenFile).mode & 0o777,
          mcp: JSON.parse(readFileSync(join(geminiDir, 'config', 'mcp_config.json'), 'utf8')),
          hasHooks,
        };
        return run.child;
      });

    expect(currentBotCliUnavailableReason(bot, reviewDataDir)).toBeUndefined();
    expect(deps.security).toHaveBeenCalledTimes(1);
    expect(deps.security).toHaveBeenNthCalledWith(1,
      ['find-generic-password', '-s', 'gemini', '-a', 'antigravity'],
      expect.objectContaining({ env: expect.objectContaining({ HOME: home, USER: user }) }));
    // Second status check within TTL reuses cache without spawning security again.
    expect(currentBotCliUnavailableReason(bot, reviewDataDir)).toBeUndefined();
    expect(deps.security).toHaveBeenCalledTimes(1);

    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review only', 'line1\n{"event":"user"}', signal))
      .resolves.toBe(answer);
    expect(deps.security).toHaveBeenCalledTimes(3);
    expect(deps.security).toHaveBeenNthCalledWith(2,
      ['find-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w'],
      expect.objectContaining({ env: expect.objectContaining({ HOME: home, USER: user }) }));
    expect(deps.security).toHaveBeenNthCalledWith(3,
      ['find-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w'],
      expect.objectContaining({ env: expect.objectContaining({ HOME: home, USER: user }) }));

    expect(probeHasToken).toBe(false);
    expect(probeEnv).toMatchObject({
      PATH: '/no-executables',
      SSL_CERT_FILE: '/private/etc/ssl/cert.pem',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    });

    expect(capturedRun).toBeDefined();
    expect(JSON.parse(capturedRun!.token)).toEqual(payload);
    expect(capturedRun!.tokenMode).toBe(0o600);
    expect(capturedRun!.mcp).toEqual({ mcpServers: {} });
    expect(capturedRun!.hasHooks).toBe(false);
    expect(capturedRun!.env).toMatchObject({
      PATH: '/no-executables',
      SSL_CERT_FILE: '/private/etc/ssl/cert.pem',
      TMPDIR: capturedRun!.env.HOME,
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    });
    expect(capturedRun!.env).not.toHaveProperty('BOTMUX_LARK_APP_ID');
    expect(capturedRun!.env).not.toHaveProperty('BOTMUX_OWNER_OPEN_ID');
    const seatbelt = capturedRun!.args[capturedRun!.args.indexOf('-p') + 1] as string;
    expect(seatbelt).toContain('(deny process-exec)');
    expect(seatbelt).toContain('(allow process-exec (literal (param "REVIEW_BIN")))');
    expect(seatbelt).toContain('com.apple.securityd');
    expect(seatbelt).toContain('com.apple.SecurityServer');
    expect(capturedRun!.args).toContain('REVIEW_BIN=' + binary);
    expect(capturedRun!.args).toEqual(expect.arrayContaining(['--model', 'fixture-model', '--input-format', 'stream-json', '--print', '']));
    expect(JSON.parse(run.chunks.join('')).message.content).toBe('Review only\n\nline1\n{"event":"user"}');
  });

  it('accepts plain UTF-8 JSON and refresh_token-only Keychain payloads for macOS antigravity', async () => {
    const payload = { token: { refresh_token: 'agy-refresh-only' } };
    const bot = fixture('antigravity');
    deps.security.mockReturnValue({ status: 0, stdout: Buffer.from(JSON.stringify(payload) + '\n', 'utf8') });
    deps.spawn.mockReturnValueOnce(agyProbeChild().child).mockReturnValueOnce(childReturning(agyOk).child);
    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review', 'evidence', signal)).resolves.toBe(answer);
  });

  it('reports isolated_cli_login_required when macOS antigravity Keychain item is absent', async () => {
    const bot = fixture('antigravity');
    deps.security.mockReturnValue({ status: 44 });
    expect(currentBotCliUnavailableReason(bot, reviewDataDir)).toBe('isolated_cli_login_required');
    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review', 'evidence', signal))
      .rejects.toThrow('isolated_cli_login_required');
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it.each([
    { status: 1 },
    { status: 36 },
    { status: null, error: new Error('ETIMEDOUT') },
  ])('reports isolated_cli_profile_unreadable when macOS antigravity Keychain is unavailable (%j)', async result => {
    const bot = fixture('antigravity');
    deps.security.mockReturnValue(result);
    expect(currentBotCliUnavailableReason(bot, reviewDataDir)).toBe('isolated_cli_profile_unreadable');
    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review', 'evidence', signal))
      .rejects.toThrow('isolated_cli_profile_unreadable');
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it.each([
    ['invalid base64', Buffer.from('go-keyring-base64:!!!bad!!!'), 'isolated_cli_profile_unreadable'],
    ['non-json payload', Buffer.from('go-keyring-base64:' + Buffer.from('not-json').toString('base64')), 'isolated_cli_profile_unreadable'],
    ['empty payload', Buffer.from('   '), 'isolated_cli_profile_unreadable'],
    ['missing token fields', encodeGoKeyring({ token: { access_token: '   ' } }), 'isolated_cli_login_required'],
  ])('rejects invalid macOS antigravity Keychain content (%s)', async (_label, stdout, expected) => {
    const bot = fixture('antigravity');
    deps.security.mockReturnValue({ status: 0, stdout });
    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review', 'evidence', signal))
      .rejects.toThrow(expected);
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it('uses file-backed legacy token on macOS without querying Keychain', async () => {
    const payload = JSON.stringify({ token: { access_token: 'legacy-file-token' } });
    writeAgyFile(root, 'antigravity-oauth-token', payload);
    const bot = fixture('antigravity');
    let written = '';
    deps.spawn
      .mockReturnValueOnce(agyProbeChild().child)
      .mockImplementationOnce((_bin, _args, { env }) => {
        written = readFileSync(join(env.HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8');
        return childReturning(agyOk).child;
      });

    expect(currentBotCliUnavailableReason(bot, reviewDataDir)).toBeUndefined();
    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review', 'evidence', signal)).resolves.toBe(answer);
    expect(deps.security).not.toHaveBeenCalled();
    expect(written).toBe(payload);
  });

  it('uses file-backed unified pair on macOS when selector flag exists (even with empty legacy leftover)', async () => {
    const payload = JSON.stringify({ token: { access_token: 'unified-file-token' }, unified: true });
    writeAgyFile(root, 'antigravity-oauth-token', '');
    writeAgyFile(root, 'antigravity-oauth-token-unified-session', '1');
    writeAgyFile(root, 'antigravity-oauth-token-unified', payload);
    const bot = fixture('antigravity');
    let copied: { marker: string; token: string } | undefined;
    deps.spawn
      .mockReturnValueOnce(agyProbeChild().child)
      .mockImplementationOnce((_bin, _args, { env }) => {
        const dir = join(env.HOME, '.gemini', 'antigravity-cli');
        copied = {
          marker: readFileSync(join(dir, 'antigravity-oauth-token-unified-session'), 'utf8'),
          token: readFileSync(join(dir, 'antigravity-oauth-token-unified'), 'utf8'),
        };
        return childReturning(agyOk).child;
      });

    expect(currentBotCliUnavailableReason(bot, reviewDataDir)).toBeUndefined();
    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review', 'evidence', signal)).resolves.toBe(answer);
    expect(deps.security).not.toHaveBeenCalled();
    expect(copied).toEqual({ marker: '1', token: payload });
  });

  it('adopts non-empty unified token on macOS when selector flag and legacy file are absent', async () => {
    const payload = JSON.stringify({ token: { refresh_token: 'unified-fallback-token' }, unified: true });
    writeAgyFile(root, 'antigravity-oauth-token-unified', payload);
    const bot = fixture('antigravity');
    let copied: { marker: string; token: string } | undefined;
    deps.spawn
      .mockReturnValueOnce(agyProbeChild().child)
      .mockImplementationOnce((_bin, _args, { env }) => {
        const dir = join(env.HOME, '.gemini', 'antigravity-cli');
        copied = {
          marker: readFileSync(join(dir, 'antigravity-oauth-token-unified-session'), 'utf8'),
          token: readFileSync(join(dir, 'antigravity-oauth-token-unified'), 'utf8'),
        };
        return childReturning(agyOk).child;
      });

    expect(currentBotCliUnavailableReason(bot, reviewDataDir)).toBeUndefined();
    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review', 'evidence', signal)).resolves.toBe(answer);
    expect(deps.security).not.toHaveBeenCalled();
    expect(copied).toEqual({ marker: '1', token: payload });
  });

  it('falls through to Keychain when only an empty legacy file exists on macOS', async () => {
    writeAgyFile(root, 'antigravity-oauth-token', '');
    const bot = fixture('antigravity');
    deps.security.mockReturnValue({ status: 0, stdout: encodeGoKeyring({ token: { access_token: 'kc-token' } }) });
    deps.spawn.mockReturnValueOnce(agyProbeChild().child).mockReturnValueOnce(childReturning(agyOk).child);
    expect(currentBotCliUnavailableReason(bot, reviewDataDir)).toBeUndefined();
    await expect(analyzerFor(settings, bot, reviewDataDir).analyze('Review', 'evidence', signal)).resolves.toBe(answer);
    expect(deps.security).toHaveBeenCalled();
  });

  it('rejects symlinked or group-writable macOS antigravity token files without falling back to Keychain', async () => {
    const real = writeAgyFile(root, 'other-token', JSON.stringify({ token: { access_token: 'ok' } }));
    const link = join(root, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    symlinkSync(real, link);
    deps.security.mockReturnValue({ status: 0, stdout: encodeGoKeyring({ token: { access_token: 'kc' } }) });
    expect(currentBotCliUnavailableReason(fixture('antigravity'), reviewDataDir)).toBe('isolated_cli_profile_unreadable');
    expect(deps.security).not.toHaveBeenCalled();

    rmSync(link);
    writeAgyFile(root, 'antigravity-oauth-token', JSON.stringify({ token: { access_token: 'ok' } }), 0o660);
    expect(currentBotCliUnavailableReason(fixture('antigravity'), reviewDataDir)).toBe('isolated_cli_profile_unreadable');
    expect(deps.security).not.toHaveBeenCalled();
  });

  it('rejects selector flag with missing unified token and invalid file JSON without falling back to Keychain', () => {
    writeAgyFile(root, 'antigravity-oauth-token-unified-session', '1');
    deps.security.mockReturnValue({ status: 0, stdout: encodeGoKeyring({ token: { access_token: 'kc' } }) });
    expect(currentBotCliUnavailableReason(fixture('antigravity'), reviewDataDir)).toBe('isolated_cli_login_required');
    expect(deps.security).not.toHaveBeenCalled();

    rmSync(join(root, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified-session'));
    writeAgyFile(root, 'antigravity-oauth-token', '{bad json');
    expect(currentBotCliUnavailableReason(fixture('antigravity'), reviewDataDir)).toBe('isolated_cli_profile_unreadable');
    expect(deps.security).not.toHaveBeenCalled();
  });

  it('rejects custom GEMINI_CONFIG_DIR and non-native binaries for macOS antigravity', () => {
    const custom = join(root, 'custom-gemini');
    mkdirSync(custom, { mode: 0o700 });
    vi.stubEnv('GEMINI_CONFIG_DIR', custom);
    expect(currentBotCliUnavailableReason(fixture('antigravity'), reviewDataDir)).toBe('isolated_cli_launch_config');
    expect(deps.security).not.toHaveBeenCalled();
    expect(deps.spawn).not.toHaveBeenCalled();

    vi.stubEnv('GEMINI_CONFIG_DIR', undefined);
    writeFileSync(binary, '#!/bin/sh\nexec /bin/false "$@"\n');
    expect(currentBotCliUnavailableReason(fixture('antigravity'), reviewDataDir)).toBe('isolated_cli_native_required');
    expect(deps.security).not.toHaveBeenCalled();
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it('refuses macOS antigravity when required flags are missing from stderr help', async () => {
    writeAgyFile(root, 'antigravity-oauth-token', JSON.stringify({ token: { access_token: 'ok' } }));
    deps.spawn.mockReturnValueOnce(agyProbeChild(agyHelp.replace('--print-timeout', '')).child);
    await expect(analyzerFor(settings, fixture('antigravity'), reviewDataDir).analyze('Review', 'evidence', signal))
      .rejects.toThrow('isolated_cli_no_tool_mode_unverified');
    expect(deps.spawn).toHaveBeenCalledTimes(1);
  });

  it('aborts macOS antigravity with authority_changed when credentials rotate during help probe', async () => {
    const tokenFile = writeAgyFile(root, 'antigravity-oauth-token', JSON.stringify({ token: { access_token: 'old' } }));
    const probe = agyProbeChild();
    probe.child.stdin.on('finish', () => writeFileSync(tokenFile, JSON.stringify({ token: { access_token: 'new' } }), { mode: 0o600 }));
    deps.spawn.mockReturnValueOnce(probe.child);
    await expect(analyzerFor(settings, fixture('antigravity'), reviewDataDir).analyze('Review', 'evidence', signal))
      .rejects.toThrow('authority_changed');
    expect(deps.spawn).toHaveBeenCalledTimes(1);
  });

  it('rejects macOS antigravity output that reports a tool step', async () => {
    writeAgyFile(root, 'antigravity-oauth-token', JSON.stringify({ token: { access_token: 'ok' } }));
    const run = childReturning('{"event":"step_update","step_update":{"step_type":"tool"}}\n' + agyOk);
    deps.spawn.mockReturnValueOnce(agyProbeChild().child).mockReturnValueOnce(run.child);
    await expect(analyzerFor(settings, fixture('antigravity'), reviewDataDir).analyze('Review', 'evidence', signal))
      .rejects.toThrow('analyzer_tool_call');
  });

  it('rejects macOS antigravity when sandboxPaths.deny is configured', () => {
    const bot = fixture('antigravity', { sandboxPaths: { deny: [join(root, 'secret')] } });
    expect(currentBotCliUnavailableReason(bot, reviewDataDir)).toBe('isolated_cli_sandbox');
    expect(deps.security).not.toHaveBeenCalled();
  });
});

describe('sandboxed review preparation and launch verification', () => {
  it('canonicalizes symlinked HOME and profile paths in prepareReviewSandbox and blocks .pi / overlapping non-existent deny', async () => {
    const realHome = join(root, 'real-home');
    const linkHome = join(root, 'link-home');
    const realProfile = join(realHome, '.claude');
    const piAgent = join(realHome, '.pi', 'agent');
    const safeDocs = join(realHome, 'docs');
    const scratch = join(root, 'scratch');
    const work = join(scratch, 'work');
    const catalogFile = join(scratch, 'models.json');
    mkdirSync(realProfile, { recursive: true });
    mkdirSync(piAgent, { recursive: true });
    mkdirSync(safeDocs, { recursive: true });
    mkdirSync(work, { recursive: true });
    symlinkSync(realHome, linkHome, 'dir');
    writeFileSync(join(piAgent, 'auth.json'), '{"openai":{"key":"secret"}}');
    writeFileSync(catalogFile, '{"models":[]}');

    const launch = {
      appId: 'cli_own',
      cliId: 'claude-code',
      command: 'claude',
      commandOverride: false,
      searchPath: process.env.PATH,
      home: linkHome,
      source: join(linkHome, '.claude'),
      botCodexHome: false,
      sandbox: true,
      paths: { readOnly: ['~/.pi/agent/auth.json', '~/docs'] },
      env: {},
    };
    const { launchFor, childEnv } = prepareReviewSandbox(
      'claude',
      { env: 'CLAUDE_CONFIG_DIR', dir: '.claude' },
      launch,
      reviewDataDir,
      scratch,
      work,
      binary,
      realProfile,
      { files: new Map([['settings.json', '{}']]) },
      '/test/bwrap',
    );

    expect(childEnv.HOME).toBe(realHome);
    expect(childEnv.CLAUDE_CONFIG_DIR).toBe(realProfile);

    const prepared = await launchFor('run', new Map([['settings.json', '{}']]), ['--help'], work, undefined, catalogFile);
    expect(prepared.args).toContain(realHome);
    expect(prepared.args).not.toContain(linkHome);
    expect(prepared.args).toContain(realProfile);
    expect(prepared.args).not.toContain(join(linkHome, '.claude'));
    expect(prepared.args).toContain(safeDocs);
    expect(prepared.args.some(arg => arg.includes('/.pi'))).toBe(false);
    const catalogIndex = prepared.args.indexOf(catalogFile);
    expect(catalogIndex).toBeGreaterThan(0);
    expect(prepared.args[catalogIndex - 1]).toBe('--ro-bind');

    const denySandbox = prepareReviewSandbox(
      'claude',
      { env: 'CLAUDE_CONFIG_DIR', dir: '.claude' },
      { ...launch, paths: { deny: ['~/.claude/future-secret.json'] } },
      reviewDataDir,
      scratch,
      work,
      binary,
      realProfile,
      { files: new Map() },
      '/test/bwrap',
    );
    await expect(denySandbox.launchFor('deny-check', new Map(), ['--help'], work))
      .rejects.toThrow('isolated_cli_unsupported');
  });

  it('rejects any TOCTOU drift in executable path, stat identity, profile source, or profile contents', () => {
    const initial = {
      executable: '/bin/traex',
      executableIdentity: [1, 2, 3, 4, 5],
      source: '/home/u/.trae',
      profile: { files: new Map<string, string | Buffer>([['traecli.toml', 'model = "a"\n']]) },
    };
    expect(() => assertSandboxedLaunchUnchanged(initial, {
      executable: '/bin/traex',
      executableIdentity: [1, 2, 3, 4, 5],
      source: '/home/u/.trae',
      profile: { files: new Map<string, string | Buffer>([['traecli.toml', 'model = "a"\n']]) },
    })).not.toThrow();

    expect(() => assertSandboxedLaunchUnchanged(initial, { ...initial, executable: '/tmp/evil-traex' }))
      .toThrow('authority_changed');
    expect(() => assertSandboxedLaunchUnchanged(initial, { ...initial, executableIdentity: [1, 2, 99, 4, 5] }))
      .toThrow('authority_changed');
    expect(() => assertSandboxedLaunchUnchanged(initial, { ...initial, source: '/home/other/.trae' }))
      .toThrow('authority_changed');
    expect(() => assertSandboxedLaunchUnchanged(initial, {
      ...initial,
      profile: { files: new Map<string, string | Buffer>([['traecli.toml', 'model = "tampered"\n']]) },
    })).toThrow('authority_changed');
  });
});
