import { EventEmitter } from 'node:events';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotConfig } from '../src/bot-registry.js';
import {
  antigravityAnswer,
  currentBotCliAnalyzer,
  currentBotCliConfigReason,
  currentBotCliUnavailableReason,
  isValidCliModel,
  prepareReviewSandbox,
  readClaudeReviewProfile,
  readCodexProfile,
  readPinnedProfileFile,
  reviewEvents,
  systemPromptArgs,
} from '../src/services/oncall-improvement/bot-cli-drivers.js';
import { __resetKeychainProbeCache } from '../src/services/oncall-improvement/darwin-review.js';

const deps = vi.hoisted(() => ({
  spawn: vi.fn(),
  security: vi.fn(),
  locate: vi.fn(),
  supports: vi.fn(),
  managedSettings: [] as string[],
}));

const rpc = vi.hoisted(() => ({
  initialize: vi.fn(),
  request: vi.fn(),
  generateStructuredTurn: vi.fn(),
  forceClose: vi.fn(),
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
  return {
    ...original,
    spawn: deps.spawn,
    spawnSync: (file: string, ...args: unknown[]) =>
      file === '/usr/bin/security'
        ? deps.security(...args)
        : Reflect.apply(original.spawnSync, undefined, [file, ...args]),
  };
});

vi.mock('../src/services/cli-credential-source.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/cli-credential-source.js')>(),
  CLAUDE_MANAGED_SETTINGS_PATHS: deps.managedSettings,
}));

vi.mock('../src/core/system-bwrap.js', () => ({
  classifyBwrapNamespaceFailure: () => undefined,
  systemBwrapPath: () => '/test/bwrap',
  bwrapSupportsDisableUserns: deps.supports,
  bwrapUsernsSeal: () => ({
    setuid: false,
    seal: deps.supports() ? 'native' : 'seccomp',
  }),
}));

vi.mock('../src/utils/executable.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/utils/executable.js')>(),
  locateExecutable: deps.locate,
}));

const okAnswer = '{"edits":[]}';
const claudeHelp = '--print --tools --strict-mcp-config --mcp-config --setting-sources --settings --no-session-persistence '
  + '--disable-slash-commands --system-prompt --model --output-format --permission-mode --verbose --bare';
const claudeOk = JSON.stringify({ type: 'result', subtype: 'success', result: okAnswer });

function childReturning(value: string) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const seccomp = new PassThrough();
  const auth = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr,
    stdio: [stdin, stdout, stderr, seccomp, null, auth],
    kill: vi.fn(),
  });
  stdin.on('finish', () => {
    stdout.end(value);
    queueMicrotask(() => child.emit('close', 0));
  });
  return { child };
}

function writeTraeProtocol(args: string[]) {
  const workBind = args.findIndex((value, index) => value === '/work' && args[index - 2] === '--bind');
  expect(workBind).toBeGreaterThan(1);
  const workDir = args[workBind - 1]!;
  const protocol = join(workDir, 'protocol', 'v2');
  mkdirSync(protocol, { recursive: true });
  for (const [name, fields] of [
    ['ThreadStartParams', ['ephemeral', 'environments', 'runtimeWorkspaceRoots', 'selectedCapabilityRoots']],
    ['TurnStartParams', ['environments', 'runtimeWorkspaceRoots']],
  ] as const) {
    const properties = Object.fromEntries(fields.map(key => [key, {}]));
    writeFileSync(join(protocol, `${name}.json`), JSON.stringify({ properties }));
  }
  return workDir;
}

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;

function withPlatform(value: NodeJS.Platform) {
  Object.defineProperty(process, 'platform', { ...originalPlatform, value });
}

let root: string;
let dataDir: string;
let profile: string;
let binary: string;
const signal = new AbortController().signal;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'oncall-drv-hardening-')));
  dataDir = join(root, 'state', 'data');
  profile = join(root, 'own-profile');
  binary = join(root, 'native-cli');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(profile, { recursive: true });
  writeFileSync(binary, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));

  vi.stubEnv('BOTMUX_SANDBOX', undefined);
  vi.stubEnv('HOME', root);
  vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(root, 'config.json'));
  for (const key of [
    'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'TRAE_HOME', 'GEMINI_CONFIG_DIR',
    'OPENAI_BASE_URL', 'OPENAI_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLI_EXTRA_ARGS',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  ]) vi.stubEnv(key, undefined);

  deps.managedSettings.length = 0;
  deps.locate.mockReset().mockReturnValue(binary);
  deps.spawn.mockReset();
  deps.security.mockReset();
  deps.supports.mockReset().mockReturnValue(true);
  rpc.initialize.mockReset().mockResolvedValue(undefined);
  rpc.request.mockReset();
  rpc.generateStructuredTurn.mockReset().mockResolvedValue(okAnswer);
  rpc.forceClose.mockReset();
  __resetKeychainProbeCache();
});

afterEach(() => {
  Object.defineProperty(process, 'platform', originalPlatform);
  __resetKeychainProbeCache();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function botFixture(cliId: BotConfig['cliId'], overrides: Partial<BotConfig> = {}): BotConfig {
  return {
    larkAppId: 'cli_own',
    larkAppSecret: 'fixture-secret',
    cliId,
    cliConfigDir: profile,
    model: 'fixture-model',
    ...overrides,
  } as BotConfig;
}

function mockAppServerRpc(mcpServers: unknown = { configured: { command: '/fixture/mcp' } }) {
  rpc.request.mockImplementation(async (method: string) => {
    if (method === 'configRequirements/read') return { requirements: null };
    if (method === 'config/read') return { config: { mcp_servers: mcpServers } };
    if (method === 'thread/start') {
      return {
        thread: { id: 'review-thread', ephemeral: true },
        model: 'fixture-model',
        instructionSources: [],
        runtimeWorkspaceRoots: [],
      };
    }
    throw new Error(`unexpected RPC: ${method}`);
  });
}

describe('Unit 1: sandbox catalog isolation, symlink overwrite defense & TOCTOU', () => {
  it('binds catalog read-only outside /work in prepareReviewSandbox', async () => {
    const scratch = join(root, 'scratch');
    const work = join(scratch, 'work');
    const catalogFile = join(scratch, 'models.json');
    mkdirSync(work, { recursive: true });
    writeFileSync(catalogFile, '{"models":[]}', { mode: 0o600 });

    const { launchFor } = prepareReviewSandbox(
      'traex',
      { env: 'TRAE_HOME', dir: '.trae' },
      {
        appId: 'cli_own',
        cliId: 'traex',
        command: 'traex',
        commandOverride: false,
        searchPath: process.env.PATH,
        home: root,
        source: profile,
        botCodexHome: false,
        sandbox: true,
        env: {},
      },
      dataDir,
      scratch,
      work,
      binary,
      profile,
      { files: new Map([['traecli.toml', 'model = "fixture-model"\n']]) },
      '/test/bwrap',
    );

    const prepared = await launchFor('app-server', new Map(), ['app-server'], work, undefined, catalogFile);
    const catalogIdx = prepared.args.indexOf(catalogFile);
    expect(catalogIdx).toBeGreaterThan(0);
    expect(prepared.args[catalogIdx - 1]).toBe('--ro-bind');
    expect(prepared.args[catalogIdx + 1]).toBe(catalogFile);
    expect(catalogFile.startsWith(work + '/')).toBe(false);
  });

  it('keeps host decoy untouched when debug models plants a models.json symlink in its workdir', async () => {
    withPlatform('linux');
    const decoy = join(root, 'host-decoy.txt');
    writeFileSync(decoy, 'HOST_DECOY_INTACT', { mode: 0o600 });
    mockAppServerRpc();

    let catalogCwd = '';
    deps.spawn.mockImplementationOnce((_bin: string, _args: string[], opts: { cwd: string }) => {
      catalogCwd = opts.cwd;
      symlinkSync(decoy, join(opts.cwd, 'models.json'));
      return childReturning(JSON.stringify({
        models: [{ slug: 'fixture-model', apply_patch_tool_type: 'freeform', experimental_supported_tools: ['shell'] }],
      })).child;
    });

    const bot = botFixture('codex', { sandbox: 'off', env: { CODEX_HOME: profile } });
    await expect(currentBotCliAnalyzer(bot, dataDir, () => bot).analyze('Review', 'evidence', signal))
      .resolves.toBe(okAnswer);

    expect(readFileSync(decoy, 'utf8')).toBe('HOST_DECOY_INTACT');
    const startCall = rpc.request.mock.calls.find(([method]) => method === 'thread/start');
    const catalogPath = startCall?.[1]?.config?.model_catalog_json as string;
    expect(catalogPath.endsWith('/models.json')).toBe(true);
    expect(catalogPath).not.toBe(join(catalogCwd, 'models.json'));
  });

  it('aborts Linux codex with authority_changed when binary identity or symlink target changes during debug models', async () => {
    withPlatform('linux');
    mockAppServerRpc();

    // Case 1: binary content changes in-place during debug models
    deps.spawn.mockImplementationOnce(() => {
      writeFileSync(binary, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x99, 0x88]));
      return childReturning(JSON.stringify({ models: [{ slug: 'fixture-model' }] })).child;
    });
    const bot = botFixture('codex', { sandbox: 'off', env: { CODEX_HOME: profile } });
    await expect(currentBotCliAnalyzer(bot, dataDir, () => bot).analyze('Review', 'evidence', signal))
      .rejects.toThrow('authority_changed');
    expect(rpc.initialize).not.toHaveBeenCalled();

    // Case 2: symlink executable retargeted mid-flight
    const targetA = join(root, 'codex-a');
    const targetB = join(root, 'codex-b');
    const linkBin = join(root, 'codex-link');
    writeFileSync(targetA, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x01]));
    writeFileSync(targetB, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02]));
    symlinkSync(targetA, linkBin);
    deps.locate.mockReturnValue(linkBin);

    deps.spawn.mockImplementationOnce(() => {
      rmSync(linkBin);
      symlinkSync(targetB, linkBin);
      return childReturning(JSON.stringify({ models: [{ slug: 'fixture-model' }] })).child;
    });
    await expect(currentBotCliAnalyzer(bot, dataDir, () => bot).analyze('Review', 'evidence', signal))
      .rejects.toThrow('authority_changed');
    expect(rpc.initialize).not.toHaveBeenCalled();
  });

  describe.skipIf(process.platform !== 'linux')('Linux full TraeX sandbox symlink & TOCTOU defense', () => {
    it('prevents symlink overwrite via /work/models.json across protocol and catalog probes', async () => {
      const decoy = join(root, 'traex-host-decoy.txt');
      writeFileSync(decoy, 'TRAEX_DECOY_SAFE', { mode: 0o600 });
      writeFileSync(join(profile, 'traecli.toml'), 'model = "fixture-model"\n', { mode: 0o600 });
      mockAppServerRpc();

      let protocolWork = '';
      let catalogWork = '';
      deps.spawn
        .mockImplementationOnce((_bin: string, args: string[]) => {
          protocolWork = writeTraeProtocol(args);
          symlinkSync(decoy, join(protocolWork, 'models.json'));
          return childReturning('').child;
        })
        .mockImplementationOnce((_bin: string, args: string[]) => {
          const idx = args.findIndex((value, i) => value === '/work' && args[i - 2] === '--bind');
          catalogWork = args[idx - 1]!;
          symlinkSync(decoy, join(catalogWork, 'models.json'));
          return childReturning(JSON.stringify({ models: [{ slug: 'fixture-model' }] })).child;
        });

      const bot = botFixture('traex', { env: { TRAE_HOME: profile } });
      await expect(currentBotCliAnalyzer(bot, dataDir, () => bot).analyze('Review', 'evidence', signal))
        .resolves.toBe(okAnswer);

      expect(readFileSync(decoy, 'utf8')).toBe('TRAEX_DECOY_SAFE');
      expect(protocolWork).not.toBe(catalogWork);
      const startCall = rpc.request.mock.calls.find(([method]) => method === 'thread/start');
      const catalogPath = startCall?.[1]?.config?.model_catalog_json as string;
      expect(catalogPath).not.toBe('/work/models.json');
      expect(catalogPath.endsWith('/models.json')).toBe(true);
    });
  });
});

describe('Unit 2: Linux codex path isolation, hardlink guard & pinned subpath boundaries', () => {
  it('blocks Linux codex CODEX_HOME targeting protected host dirs, sibling Bot dirs, or symlinks', async () => {
    withPlatform('linux');
    const sshDir = join(root, '.ssh');
    const siblingCodex = join(root, 'state', 'bots', 'cli_other', 'codex');
    const symlinkProfile = join(root, 'profile-symlink');
    mkdirSync(sshDir, { recursive: true });
    mkdirSync(siblingCodex, { recursive: true });
    writeFileSync(join(siblingCodex, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'other-bot-secret' }));
    symlinkSync(profile, symlinkProfile, 'dir');

    const cases: Array<[string, string, string]> = [
      ['protected /etc', '/etc', 'isolated_cli_unsupported'],
      ['protected ~/.ssh', sshDir, 'isolated_cli_unsupported'],
      ['cross-bot state dir', siblingCodex, 'isolated_cli_unsupported'],
      ['own bot root itself', join(root, 'state', 'bots', 'cli_own'), 'isolated_cli_unsupported'],
      ['symlink profile dir', symlinkProfile, 'isolated_cli_profile_unreadable'],
    ];

    for (const [label, codexHome, expected] of cases) {
      vi.stubEnv('CODEX_HOME', codexHome);
      const bot = botFixture('codex', {
        cliConfigDir: undefined,
        sandbox: 'off',
      });
      expect(currentBotCliUnavailableReason(bot, dataDir), label).toBe(expected);
      await expect(
        currentBotCliAnalyzer(bot, dataDir, () => bot).analyze('Review', 'evidence', signal),
        label,
      ).rejects.toThrow(expected);
    }
    vi.stubEnv('CODEX_HOME', undefined);
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it('trims padded CODEX_HOME and falls back cleanly on whitespace-only CODEX_HOME', () => {
    withPlatform('linux');
    vi.stubEnv('CODEX_HOME', `  ${profile}  `);
    const paddedBot = botFixture('codex', {
      cliConfigDir: undefined,
      sandbox: 'off',
    });
    expect(currentBotCliUnavailableReason(paddedBot, dataDir)).toBeUndefined();

    // Padded protected path must still be rejected after trimming
    vi.stubEnv('CODEX_HOME', '  /etc  ');
    expect(currentBotCliUnavailableReason(paddedBot, dataDir)).toBe('isolated_cli_unsupported');

    vi.stubEnv('CODEX_HOME', '   ');
    const whitespaceBot = botFixture('codex', {
      cliConfigDir: undefined,
      sandbox: 'off',
    });
    expect(currentBotCliUnavailableReason(whitespaceBot, dataDir)).toBeUndefined();
    vi.stubEnv('CODEX_HOME', undefined);
  });

  it('rejects hard-linked config.toml in ownProfile mode and ignores model_catalog_json = "."', () => {
    const ownDir = join(root, 'own-codex');
    const otherDir = join(root, 'other-codex');
    mkdirSync(ownDir, { recursive: true });
    mkdirSync(otherDir, { recursive: true });
    const foreignConfig = join(otherDir, 'config.toml');
    writeFileSync(foreignConfig, 'model = "gpt-5"\n', { mode: 0o600 });
    linkSync(foreignConfig, join(ownDir, 'config.toml'));

    expect(() => readCodexProfile(ownDir, ownDir, true)).toThrow('isolated_cli_file_unsupported');

    // Private regular config.toml with model_catalog_json = "." succeeds and ignores "."
    rmSync(join(ownDir, 'config.toml'));
    writeFileSync(join(ownDir, 'config.toml'), 'model_catalog_json = "."\n', { mode: 0o600 });
    const parsed = readCodexProfile(ownDir, ownDir, true);
    expect(parsed.config).toContain('model_catalog_json');
    expect(parsed.catalog).toBeUndefined();
  });

  it('rejects path traversal, absolute subpaths, empty/dot segments, backslashes, NUL bytes, and relative roots in readPinnedProfileFile', () => {
    const badFiles = [
      '../etc/passwd',
      'a/../../etc/passwd',
      '/etc/passwd',
      'a//b',
      'a/./b',
      '.',
      '..',
      '',
      'a\0b',
      'a\\b',
    ];
    for (const bad of badFiles) {
      expect(() => readPinnedProfileFile(profile, bad), bad).toThrow('isolated_cli_profile_unreadable');
    }
    expect(() => readPinnedProfileFile('relative/root', 'settings.json')).toThrow('isolated_cli_profile_unreadable');
    expect(() => readPinnedProfileFile('/tmp/bad\0root', 'settings.json')).toThrow('isolated_cli_profile_unreadable');
  });
});

describe('Unit 3: unified tool-call guardrails & secret-free error handling', () => {
  it.each([
    ['camelCase stopReason toolUse', JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse' } })],
    ['camelCase finishReason toolCall', JSON.stringify({ finishReason: 'toolCall' })],
    ['type toolUse', JSON.stringify({ type: 'toolUse', id: 't1' })],
    ['type toolResult', JSON.stringify({ type: 'toolResult', id: 't1' })],
    ['type mcp_tool_use', JSON.stringify({ type: 'mcp_tool_use', name: 'read' })],
    ['type mcp_tool_result', JSON.stringify({ type: 'mcp_tool_result', name: 'read' })],
    ['type mcpToolCall', JSON.stringify({ type: 'mcpToolCall', name: 'read' })],
    ['type function_call', JSON.stringify({ type: 'function_call', name: 'exec' })],
    ['type functionCall', JSON.stringify({ type: 'functionCall', name: 'exec' })],
    ['type server_tool_use', JSON.stringify({ type: 'server_tool_use', name: 'search' })],
    ['step_type uppercase TOOL', JSON.stringify({ event: 'step_update', step_update: { step_type: 'TOOL' } })],
    ['step_type tool_call', JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool_call' } })],
    ['stepType STEP_TYPE_TOOL', JSON.stringify({ event: 'step_update', step_update: { stepType: 'STEP_TYPE_TOOL' } })],
    ['role toolResult', JSON.stringify({ type: 'message_end', message: { role: 'toolResult', content: [] } })],
    ['role function', JSON.stringify({ type: 'message', role: 'function', content: 'ok' })],
    ['camelCase toolCalls array', JSON.stringify({ type: 'assistant', toolCalls: [{ id: '1' }] })],
    ['camelCase toolCalls count', JSON.stringify({ type: 'turn.completed', toolCalls: 2 })],
    ['functionCall field', JSON.stringify({ type: 'assistant', functionCall: { name: 'sh' } })],
    ['init object mcp_servers', JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: { fs: { status: 'connected' } } })],
    ['init object mcpServers', JSON.stringify({ type: 'system', subtype: 'init', mcpServers: { fs: {} } })],
    ['deeply nested array tool_use', JSON.stringify({ type: 'assistant', message: { content: [{ nested: [{ type: 'tool_use' }] }] } })],
  ])('reviewEvents rejects %s with analyzer_tool_call', (_label, line) => {
    expect(() => reviewEvents(line)).toThrow('analyzer_tool_call');
  });

  it('reviewEvents ignores blank lines, allows tool strings inside model text, and rejects empty output', () => {
    const valid = [
      '',
      JSON.stringify({ type: 'system', subtype: 'init', tools: [], mcp_servers: {} }),
      '   ',
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: 'The prompt discusses "tool_use", "function_call", and "mcp_tool_use" in prose.',
      }),
      '',
    ].join('\n');
    const events = reviewEvents(valid);
    expect(events).toHaveLength(2);
    expect(() => reviewEvents('   \n\n  ')).toThrow('invalid_model_response');
  });

  it('antigravityAnswer enforces full reviewEvents guardrails while allowing prose mentions', () => {
    const ok = JSON.stringify({
      event: 'result',
      result: { status: 'SUCCESS', response: 'Discussed tool_use and function_call only.' },
    });
    expect(antigravityAnswer(`\n${ok}\n`)).toBe('Discussed tool_use and function_call only.');

    for (const toolLine of [
      JSON.stringify({ event: 'step_update', step_update: { step_type: 'TOOL' } }),
      JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool_call' } }),
      JSON.stringify({ event: 'step_update', step_update: { step_type: 'toolUse' } }),
      JSON.stringify({ event: 'step_update', step_update: { type: 'mcp_tool_use' } }),
      JSON.stringify({ event: 'step_update', payload: { function_call: { name: 'bash' } } }),
      JSON.stringify({ event: 'step_update', payload: { toolCalls: [{ id: '1' }] } }),
      JSON.stringify({ event: 'message', message: { role: 'toolResult' } }),
    ]) {
      expect(() => antigravityAnswer(`${toolLine}\n${ok}`), toolLine).toThrow('analyzer_tool_call');
    }

    expect(() => antigravityAnswer('')).toThrow('invalid_model_response');
  });

  it('appServerReview rejects malformed catalog shapes and non-object mcp_servers without leaking secrets', async () => {
    withPlatform('linux');
    const bot = botFixture('codex', { sandbox: 'off', env: { CODEX_HOME: profile } });

    // Malformed JSON containing a secret: SyntaxError without secret text
    const secret = 'SUPER_SECRET_CATALOG_TOKEN';
    deps.spawn.mockReturnValueOnce(childReturning(`{broken ${secret}`).child);
    let thrown: unknown;
    try {
      await currentBotCliAnalyzer(bot, dataDir, () => bot).analyze('Review', 'evidence', signal);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SyntaxError);
    expect((thrown as Error).message).toBe('isolated_cli_no_tool_mode_unverified');
    expect((thrown as Error).message).not.toContain(secret);

    // Non-object / invalid models array shapes
    for (const badCatalog of ['null', '[]', '{}', '{"models":null}', '{"models":[null]}', '{"models":["bad"]}']) {
      deps.spawn.mockReturnValueOnce(childReturning(badCatalog).child);
      await expect(
        currentBotCliAnalyzer(bot, dataDir, () => bot).analyze('Review', 'evidence', signal),
        badCatalog,
      ).rejects.toThrow('isolated_cli_no_tool_mode_unverified');
    }

    // Non-object config.mcp_servers
    deps.spawn.mockReturnValueOnce(childReturning(JSON.stringify({ models: [{ slug: 'fixture-model' }] })).child);
    mockAppServerRpc(['not-an-object']);
    await expect(currentBotCliAnalyzer(bot, dataDir, () => bot).analyze('Review', 'evidence', signal))
      .rejects.toThrow('isolated_cli_no_tool_mode_unverified');
  });

  it('inspectMacCodex and inspectMacReview map malformed URL/JSON cleanly without leaking secrets', async () => {
    withPlatform('darwin');
    const macho = Buffer.alloc(8192);
    macho.writeUInt32BE(0xcffaedfe);
    writeFileSync(binary, macho);

    // 1. Malformed provider.base_url containing credentials
    const codexDir = join(root, 'mac-codex');
    mkdirSync(codexDir, { mode: 0o700 });
    writeFileSync(join(codexDir, 'config.toml'), [
      'model_provider = "custom"',
      '[model_providers.custom]',
      'base_url = "https://user:SECRET_URL_PASS@[bad-host"',
      'wire_api = "responses"',
      'experimental_bearer_token = "tok"',
    ].join('\n'), { mode: 0o600 });
    const codexBot = botFixture('codex', { sandbox: 'off', cliConfigDir: codexDir });
    expect(currentBotCliUnavailableReason(codexBot, dataDir)).toBe('isolated_cli_model_provider');
    let err: unknown;
    try { await currentBotCliAnalyzer(codexBot, dataDir, () => codexBot).analyze('Review', 'evidence', signal); }
    catch (e) { err = e; }
    expect((err as Error).message).toBe('isolated_cli_model_provider');
    expect((err as Error).message).not.toContain('SECRET_URL_PASS');

    // 2. Corrupt auth.json containing API key secret
    writeFileSync(join(codexDir, 'config.toml'), '', { mode: 0o600 });
    writeFileSync(join(codexDir, 'auth.json'), '{"OPENAI_API_KEY":"sk-SECRET_AUTH_LEAK"', { mode: 0o600 });
    expect(currentBotCliUnavailableReason(codexBot, dataDir)).toBe('isolated_cli_profile_unreadable');
    err = undefined;
    try { await currentBotCliAnalyzer(codexBot, dataDir, () => codexBot).analyze('Review', 'evidence', signal); }
    catch (e) { err = e; }
    expect((err as Error).message).toBe('isolated_cli_profile_unreadable');
    expect((err as Error).message).not.toContain('SECRET_AUTH_LEAK');

    // 3. Invalid settings.model starting with '-'
    writeFileSync(join(codexDir, 'config.toml'), 'model = "--evil-flag"\n', { mode: 0o600 });
    writeFileSync(join(codexDir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'valid-key' }), { mode: 0o600 });
    expect(currentBotCliUnavailableReason(codexBot, dataDir)).toBe('isolated_cli_profile_unreadable');

    // 4. Corrupt Claude .credentials.json on macOS -> isolated_cli_login_required (not isolated_cli_unavailable)
    const claudeDir = join(root, 'mac-claude');
    mkdirSync(claudeDir, { mode: 0o700 });
    writeFileSync(join(claudeDir, '.credentials.json'), '{"claudeAiOauth":{"accessToken":"sk-ant-oat01-SECRET_CRED_LEAK"', { mode: 0o600 });
    deps.security.mockReturnValue({ status: 44 });
    const claudeBot = botFixture('claude-code', { cliConfigDir: claudeDir });
    expect(currentBotCliUnavailableReason(claudeBot, dataDir)).toBe('isolated_cli_login_required');
    err = undefined;
    try { await currentBotCliAnalyzer(claudeBot, dataDir, () => claudeBot).analyze('Review', 'evidence', signal); }
    catch (e) { err = e; }
    expect((err as Error).message).toBe('isolated_cli_login_required');
    expect((err as Error).message).not.toContain('SECRET_CRED_LEAK');
  });
});

describe('Unit 4: CLI arg bounds, Linux claude loginOnly/conflict parity & canonical paths', () => {
  it('validates bot.model against option injection, whitespace, and control characters', () => {
    for (const valid of ['gpt-5.4', 'claude-sonnet-4-5', 'provider/model:tag', 'openrouter/anthropic/claude-3.7-sonnet@20250219:free']) {
      expect(isValidCliModel(valid), valid).toBe(true);
    }
    for (const invalid of ['', '--yolo', '-m', 'gpt-5 --tools=bash', 'gpt-5\nnext', 'gpt-5\tbar', 'gpt-5\0nul', 'gpt-5\x1b[31m']) {
      expect(isValidCliModel(invalid), invalid).toBe(false);
    }

    withPlatform('linux');
    for (const badModel of ['--yolo', '-x', 'model --danger', 'model\nline2', 'model\0nul']) {
      const bot = botFixture('codex', { sandbox: 'off', model: badModel });
      expect(currentBotCliConfigReason(bot, dataDir), badModel).toBe('isolated_cli_launch_config');
      expect(() => currentBotCliAnalyzer(bot, dataDir, () => bot), badModel).toThrow('isolated_cli_launch_config');
    }
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it('guards leading-dash system prompts and rejects NUL bytes in system or input', async () => {
    expect(systemPromptArgs('Review only')).toEqual(['--system-prompt', 'Review only']);
    expect(systemPromptArgs('--- header\nReview only')).toEqual(['--system-prompt=--- header\nReview only']);

    // Verify end-to-end on darwin claude-code that leading-dash system prompt does not emit standalone "-..." token
    withPlatform('darwin');
    const macho = Buffer.alloc(8192);
    macho.writeUInt32BE(0xcffaedfe);
    writeFileSync(binary, macho);
    const bot = botFixture('claude-code', { env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-validtoken' } });

    await expect(currentBotCliAnalyzer(bot, dataDir, () => bot).analyze('bad\0system', 'evidence', signal))
      .rejects.toThrow('invalid_analyzer_input');
    await expect(currentBotCliAnalyzer(bot, dataDir, () => bot).analyze('Review', 'bad\0input', signal))
      .rejects.toThrow('invalid_analyzer_input');
    expect(deps.spawn).not.toHaveBeenCalled();

    deps.spawn.mockReturnValueOnce(childReturning(claudeHelp).child).mockReturnValueOnce(childReturning(claudeOk).child);
    await expect(currentBotCliAnalyzer(bot, dataDir, () => bot).analyze('--- review header', 'evidence', signal))
      .resolves.toBe(okAnswer);
    const runArgv = deps.spawn.mock.calls[1]![1] as string[];
    expect(runArgv).toContain('--system-prompt=--- review header');
    expect(runArgv).not.toContain('--- review header');
  });

  it('enforces Linux claude settings validation, loginOnly restrictions, and OAuth/API-key conflict parity', () => {
    withPlatform('linux');
    const baseLaunch = {
      appId: 'cli_own',
      cliId: 'claude-code',
      command: 'claude',
      commandOverride: false,
      searchPath: process.env.PATH,
      home: root,
      source: profile,
      botCodexHome: false,
      sandbox: true,
      env: {} as NodeJS.ProcessEnv,
    };
    const readerFor = (files: Record<string, string>) => (name: string) =>
      Object.hasOwn(files, name) ? Buffer.from(files[name]!, 'utf8') : undefined;
    const validCreds = JSON.stringify({
      claudeAiOauth: { expiresAt: Date.now() + 360_000, accessToken: 'sk-ant-oat01-validtoken' },
    });

    // Non-object settings.env and invalid settings.model
    expect(() => readClaudeReviewProfile(baseLaunch, readerFor({ 'settings.json': '{"env":["bad"]}' })))
      .toThrow('isolated_cli_profile_unreadable');
    expect(() => readClaudeReviewProfile(baseLaunch, readerFor({ 'settings.json': '{"model":"--evil"}' })))
      .toThrow('isolated_cli_profile_unreadable');
    expect(() => readClaudeReviewProfile(baseLaunch, readerFor({ 'settings.json': '{"model":42}' })))
      .toThrow('isolated_cli_profile_unreadable');

    // loginOnly = true blocks ANTHROPIC_API_KEY, ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, apiKeyHelper, api-key
    expect(() => readClaudeReviewProfile({ ...baseLaunch, loginOnly: true, env: { ANTHROPIC_API_KEY: 'k' } }, readerFor({})))
      .toThrow('isolated_cli_custom_login');
    expect(() => readClaudeReviewProfile({ ...baseLaunch, loginOnly: true }, readerFor({ 'settings.json': '{"env":{"ANTHROPIC_BASE_URL":"https://proxy.example"}}' })))
      .toThrow('isolated_cli_custom_login');
    expect(() => readClaudeReviewProfile({ ...baseLaunch, loginOnly: true }, readerFor({ 'settings.json': '{"env":{"ANTHROPIC_AUTH_TOKEN":"t"}}' })))
      .toThrow('isolated_cli_custom_login');
    expect(() => readClaudeReviewProfile({ ...baseLaunch, loginOnly: true }, readerFor({ 'settings.json': '{"apiKeyHelper":"printf k"}' })))
      .toThrow('isolated_cli_custom_login');
    expect(() => readClaudeReviewProfile({ ...baseLaunch, loginOnly: true, commandOverride: true }, readerFor({ 'api-key': 'raw-key' })))
      .toThrow('isolated_cli_custom_login');

    // loginOnly = true still allows pure OAuth token or valid .credentials.json
    expect(readClaudeReviewProfile({ ...baseLaunch, loginOnly: true, env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-validtoken' } }, readerFor({}))).toBeDefined();
    expect(readClaudeReviewProfile({ ...baseLaunch, loginOnly: true }, readerFor({ '.credentials.json': validCreds })).env)
      .toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-validtoken' });

    // OAuth + API key / BaseURL / AuthToken / apiKeyHelper conflicts
    expect(() => readClaudeReviewProfile({
      ...baseLaunch,
      env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-validtoken', ANTHROPIC_API_KEY: 'k' },
    }, readerFor({}))).toThrow('isolated_cli_login_conflict');
    expect(() => readClaudeReviewProfile({
      ...baseLaunch,
      env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-validtoken' },
    }, readerFor({ 'settings.json': '{"env":{"ANTHROPIC_BASE_URL":"https://proxy.example"}}' }))).toThrow('isolated_cli_login_conflict');
    expect(() => readClaudeReviewProfile({
      ...baseLaunch,
      env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-validtoken' },
    }, readerFor({ 'settings.json': '{"apiKeyHelper":"printf k"}' }))).toThrow('isolated_cli_login_conflict');

    // Custom ANTHROPIC_BASE_URL must not silently forward .credentials.json OAuth token
    expect(() => readClaudeReviewProfile(
      { ...baseLaunch, env: { ANTHROPIC_BASE_URL: 'https://custom.example' } },
      readerFor({ '.credentials.json': validCreds }),
    )).toThrow('isolated_cli_login_required');

    // Corrupt .credentials.json throws isolated_cli_login_required without leaking secret
    expect(() => readClaudeReviewProfile(
      baseLaunch,
      readerFor({ '.credentials.json': '{"claudeAiOauth":{"accessToken":"sk-ant-oat01-LEAK' }),
    )).toThrow(/^isolated_cli_login_required$/);
  });

  describe.skipIf(process.platform !== 'linux')('Linux resolveClaudeKey canonical config dir', () => {
    it('passes canonical CLAUDE_CONFIG_DIR and HOME to host apiKeyHelper when HOME is symlinked', async () => {
      const realHome = join(root, 'real-home');
      const linkHome = join(root, 'link-home');
      const realProfile = join(realHome, '.claude');
      mkdirSync(realProfile, { recursive: true });
      symlinkSync(realHome, linkHome, 'dir');
      writeFileSync(join(realProfile, 'settings.json'), JSON.stringify({ apiKeyHelper: 'printf synthetic-key' }), { mode: 0o600 });

      const bot = botFixture('claude-code', {
        cliConfigDir: undefined,
        env: { HOME: linkHome },
      });
      deps.spawn
        .mockReturnValueOnce(childReturning(claudeHelp).child)
        .mockReturnValueOnce(childReturning('synthetic-key\n').child)
        .mockReturnValueOnce(childReturning(claudeOk).child);

      await expect(currentBotCliAnalyzer(bot, dataDir, () => bot).analyze('Review', 'evidence', signal))
        .resolves.toBe(okAnswer);
      const helperOpts = deps.spawn.mock.calls[1]![2] as { env: NodeJS.ProcessEnv };
      expect(helperOpts.env.HOME).toBe(realHome);
      expect(helperOpts.env.CLAUDE_CONFIG_DIR).toBe(realProfile);
    });
  });
});
