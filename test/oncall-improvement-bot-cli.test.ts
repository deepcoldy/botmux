import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotConfig } from '../src/bot-registry.js';
import { analyzerFor } from '../src/services/oncall-improvement/analyzer.js';

const deps = vi.hoisted(() => ({ spawn: vi.fn(), locate: vi.fn() }));
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), spawn: deps.spawn,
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
    expect(deps.locate).toHaveBeenCalledWith(executable);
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
    { cliId: 'traex' }, { cliId: 'opencode' }, { cliId: 'antigravity' },
    { wrapperCli: '/test/wrapper' }, { credentialsSourceDir: '/test/separate' }, { cliLaunchMode: 'forge-traex' },
    { codexAuthSync: 'isolated' }, { codexProfile: 'alternate' }, { codexInstancePool: { enabled: false } },
    { readIsolation: true }, { env: { OPENAI_BASE_URL: 'https://example.test' } }, { env: { CODEX_API_KEY: 'fixture' } },
  ])('rejects unsupported launch configuration before starting a CLI (%j)', overrides => {
    expect(() => analyzerFor(settings, fixture('codex', overrides as Partial<BotConfig>), root)).toThrow('isolated_cli_unsupported');
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it('does not fall back to native Claude OAuth for a Bot configured with Bedrock', () => {
    const bot = fixture('claude-code', { env: { CLAUDE_CODE_USE_BEDROCK: '1' } });
    expect(() => analyzerFor(settings, bot, root)).toThrow('isolated_cli_unsupported');
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it.each([
    ['codex', 'config.toml', 'model_provider = "private"', codexHelp],
    ['claude-code', 'settings.json', '{"apiKeyHelper":"/fixture/helper"}', claudeHelp],
  ] as const)('refuses an alternate %s profile login before sending anything', async (cliId, file, configuration, help) => {
    writeFileSync(join(profile, file), configuration);
    const probe = childReturning(help);
    deps.spawn.mockReturnValueOnce(probe.child);
    await expect(analyzerFor(settings, fixture(cliId), root).analyze('Review', 'fixture evidence', signal))
      .rejects.toThrow('isolated_cli_unsupported');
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
    [{ readIsolation: true }, 'isolated_cli_unsupported'],
    [{ sandboxNetwork: false }, 'analyzer_network_policy_unsupported'],
    [{ model: 'new-model' }, 'authority_changed'],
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
