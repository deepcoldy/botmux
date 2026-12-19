/**
 * Real subprocess end-to-end verification for one-shot AI titles and semantic
 * task-routing matching on `opencode2`, `codebuddy`, and `codex-app`.
 *
 * Places real executable Node shim binaries (`opencode2`, `codebuddy`, `codex`)
 * into a temporary directory prepended to `PATH` and exercises the production
 * `generateOneShotTitle` and `runBotOneShotMatcher` entry points end-to-end.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerBot, type BotConfig } from '../src/bot-registry.js';
import { evaluateCandidates } from '../src/core/task-routing/selector.js';
import { runBotOneShotMatcher } from '../src/core/task-routing/bot-matcher.js';
import type { BotRuntimeSnapshot } from '../src/core/task-routing/model.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import {
  ONE_SHOT_ARGV,
  generateOneShotTitle,
  oneShotTitleAllowed,
  resolveOneShotCommand,
  supportsOneShotTitle,
} from '../src/services/session-group-title.js';
import { resolveNodeExecutable } from './helpers/ts-runner.js';

const FAKE_CODEX_APP_SERVER = resolve('test/fixtures/fake-codex-app-server.mjs');
const NOW = 1_800_000_000_000;

const MANAGED_ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'PATH',
  'SESSION_DATA_DIR',
  'BOTMUX_GLOBAL_CONFIG_FILE',
  'BOTMUX_SANDBOX',
  'LARK_APP_SECRET',
  'GITHUB_TOKEN',
  'BOTMUX_SESSION_ID',
  'TMUX',
  'BOTMUX_MCP_GATEWAY_REQUIRED',
  'BOTMUX_MCP_GATEWAY_SOCKET',
  'PROTECTED_TITLE_TEST_TOKEN',
  'SHIM_EVIDENCE_PATH',
  'SHIM_MODE',
  'SHIM_ATTEMPT_PATH',
  'CODEX_HOME',
  'FAKE_CODEX_LOG',
  'FAKE_CODEX_ENV_LOG',
  'FAKE_CODEX_FINAL_TEXT',
] as const;

function makeCandidateSnapshot(larkAppId: string, name: string, costTier: 'low' | 'high'): BotRuntimeSnapshot {
  return {
    larkAppId,
    name,
    cliId: 'claude-code',
    isSteward: false,
    apiOnly: false,
    configOrder: costTier === 'low' ? 0 : 1,
    profile: { enabled: true, costTier },
    runtime: {
      online: true,
      probeStatus: 'ok',
      larkConnected: true,
      workingCount: 0,
      queuedCount: 0,
      residentCount: 0,
      maxLiveWorkers: null,
      limitedCount: 0,
    },
  };
}

function writeExecutableShim(binDir: string, name: string, nodeBin: string, body: string): string {
  const fullPath = join(binDir, name);
  writeFileSync(fullPath, `#!${nodeBin}\n${body}`, { mode: 0o755 });
  return fullPath;
}

describe.skipIf(process.platform === 'win32')('session-group & /g AI titles + matcher E2E (opencode2, codebuddy, codex-app)', () => {
  let rootDir: string;
  let homeDir: string;
  let binDir: string;
  let configFile: string;
  let savedEnv: Record<string, string | undefined>;
  let nodeBin: string;

  beforeEach(() => {
    const resolvedNode = resolveNodeExecutable();
    if (!resolvedNode) throw new Error('real Node executable is required for subprocess E2E tests');
    nodeBin = resolvedNode;

    savedEnv = {};
    for (const key of MANAGED_ENV_KEYS) savedEnv[key] = process.env[key];

    rootDir = mkdtempSync(join(tmpdir(), 'botmux-title-cli-e2e-'));
    homeDir = join(rootDir, 'home');
    binDir = join(rootDir, 'bin');
    configFile = join(rootDir, 'global.json');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    // Ensure login/interactive shell PATH probes (resolveCommand('codex')) also resolve our temp binDir first.
    const pathExport = `export PATH=${JSON.stringify(binDir)}:"$PATH"\n`;
    for (const rc of ['.profile', '.zprofile', '.bashrc', '.zshrc']) {
      writeFileSync(join(homeDir, rc), pathExport, { mode: 0o600 });
    }

    // Configure one rejected protected-MCP env key so we can assert it is stripped from every child.
    writeFileSync(configFile, JSON.stringify({
      protectedMcpCapabilities: {
        'fixture.redacted.v1': {
          secret: { source: 'env', name: 'PROTECTED_TITLE_TEST_TOKEN' },
        },
      },
    }));

    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    delete process.env.CODEX_HOME;
    process.env.PATH = `${binDir}${delimiter}${savedEnv.PATH ?? ''}`;
    process.env.SESSION_DATA_DIR = join(homeDir, '.botmux', 'data');
    process.env.BOTMUX_GLOBAL_CONFIG_FILE = configFile;
    process.env.BOTMUX_SANDBOX = '0';
    process.env.LARK_APP_SECRET = 'daemon-lark-secret-must-strip';
    process.env.GITHUB_TOKEN = 'daemon-gh-token-must-strip';
    process.env.BOTMUX_SESSION_ID = 'daemon-sess-id-must-strip';
    process.env.TMUX = '/tmp/daemon-tmux-must-strip';
    process.env.BOTMUX_MCP_GATEWAY_REQUIRED = '1';
    process.env.BOTMUX_MCP_GATEWAY_SOCKET = '/tmp/daemon-mcp.sock';
    process.env.PROTECTED_TITLE_TEST_TOKEN = 'protected-mcp-secret-must-strip';
    invalidateGlobalConfigCache();

    // Real executable `opencode2` shim on PATH.
    writeExecutableShim(binDir, 'opencode2', nodeBin, `
import { appendFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const mode = process.env.SHIM_MODE ?? 'title';
if (process.env.SHIM_ATTEMPT_PATH) appendFileSync(process.env.SHIM_ATTEMPT_PATH, 'attempt\\n');
if (process.env.SHIM_EVIDENCE_PATH) {
  writeFileSync(process.env.SHIM_EVIDENCE_PATH, JSON.stringify({
    argv: args,
    env: {
      LARK_APP_SECRET: process.env.LARK_APP_SECRET ?? null,
      GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? null,
      BOTMUX_SESSION_ID: process.env.BOTMUX_SESSION_ID ?? null,
      TMUX: process.env.TMUX ?? null,
      PROTECTED_TITLE_TEST_TOKEN: process.env.PROTECTED_TITLE_TEST_TOKEN ?? null,
      OPENCODE_PROVIDER_TOKEN: process.env.OPENCODE_PROVIDER_TOKEN ?? null,
    },
  }));
}
if (mode === 'failstdout') {
  // Non-zero exit WITH non-empty stdout: the stdout is an error message, not a title.
  process.stdout.write('upstream gateway unavailable\\n');
  process.exit(7);
}
if (mode === 'fail') {
  process.stderr.write('opencode2 upstream gateway unavailable\\n');
  process.exit(1);
}
if (mode === 'timeout' || mode === 'partialtimeout') {
  if (mode === 'partialtimeout') process.stdout.write('partial title before timeout\\n');
  setTimeout(() => process.exit(0), 30_000);
} else if (mode === 'matcher') {
  process.stdout.write('[2026-12-13T10:00:00Z] opencode2 run\\n{"selectedAppId":"cli_worker_low","confidence":"high","reason":"opencode2 matched"}\\n');
} else {
  process.stdout.write('[2026-12-13T10:00:00Z] starting opencode2 run\\n"修复 OpenCode2 标题路由"。\\n');
}
`);

    // Real executable `codebuddy` shim on PATH, with a variadic `--tools` parser to prove `--` prevents prompt swallowing.
    writeExecutableShim(binDir, 'codebuddy', nodeBin, `
import { appendFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const mode = process.env.SHIM_MODE ?? 'title';
if (process.env.SHIM_ATTEMPT_PATH) appendFileSync(process.env.SHIM_ATTEMPT_PATH, 'attempt\\n');

// Simulate Commander-style variadic --tools <tools...> parsing.
let printMode = false;
const parsedTools = [];
const positionals = [];
let endOfOptions = false;
for (let i = 0; i < args.length; i++) {
  const token = args[i];
  if (endOfOptions) {
    positionals.push(token);
    continue;
  }
  if (token === '--') {
    endOfOptions = true;
    continue;
  }
  if (token === '-p' || token === '--print') {
    printMode = true;
    continue;
  }
  if (token === '--tools') {
    while (i + 1 < args.length && args[i + 1] !== '--' && !args[i + 1].startsWith('-')) {
      parsedTools.push(args[++i]);
    }
    continue;
  }
  positionals.push(token);
}

if (process.env.SHIM_EVIDENCE_PATH) {
  writeFileSync(process.env.SHIM_EVIDENCE_PATH, JSON.stringify({
    argv: args,
    printMode,
    parsedTools,
    positionals,
    env: {
      LARK_APP_SECRET: process.env.LARK_APP_SECRET ?? null,
      GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? null,
      BOTMUX_SESSION_ID: process.env.BOTMUX_SESSION_ID ?? null,
      TMUX: process.env.TMUX ?? null,
      PROTECTED_TITLE_TEST_TOKEN: process.env.PROTECTED_TITLE_TEST_TOKEN ?? null,
      CODEBUDDY_CONFIG_DIR: process.env.CODEBUDDY_CONFIG_DIR ?? null,
      CODEBUDDY_API_TOKEN: process.env.CODEBUDDY_API_TOKEN ?? null,
    },
  }));
}
if (mode === 'fail') {
  process.stderr.write('codebuddy auth expired\\n');
  process.exit(2);
}
if (mode === 'timeout') {
  setTimeout(() => process.exit(0), 30_000);
} else if (!printMode || positionals.length !== 1) {
  process.stderr.write('invalid codebuddy invocation: missing print mode or positional prompt\\n');
  process.exit(3);
} else if (mode === 'matcher') {
  process.stdout.write('{"selectedAppId":"cli_worker_high","confidence":"high","reason":"codebuddy matched"}\\n');
} else {
  process.stdout.write('  \`CodeBuddy 会话自动标题\`  \\n');
}
`);

    // Real executable `codex` shim on PATH: supports both `app-server` (title path) and `exec` (bot-matcher path).
    writeExecutableShim(binDir, 'codex', nodeBin, `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const mode = process.env.SHIM_MODE ?? 'title';
if (process.env.SHIM_EVIDENCE_PATH) {
  const codexHome = process.env.CODEX_HOME ?? '';
  const configPath = codexHome ? join(codexHome, 'config.toml') : '';
  writeFileSync(process.env.SHIM_EVIDENCE_PATH, JSON.stringify({
    argv: args,
    codexHome,
    authExists: codexHome ? existsSync(join(codexHome, 'auth.json')) : false,
    configExists: configPath ? existsSync(configPath) : false,
    configText: configPath && existsSync(configPath) ? readFileSync(configPath, 'utf8') : null,
    env: {
      LARK_APP_SECRET: process.env.LARK_APP_SECRET ?? null,
      GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? null,
      BOTMUX_SESSION_ID: process.env.BOTMUX_SESSION_ID ?? null,
      TMUX: process.env.TMUX ?? null,
      PROTECTED_TITLE_TEST_TOKEN: process.env.PROTECTED_TITLE_TEST_TOKEN ?? null,
      BOTMUX_MCP_GATEWAY_REQUIRED: process.env.BOTMUX_MCP_GATEWAY_REQUIRED ?? null,
      BOTMUX_MCP_GATEWAY_SOCKET: process.env.BOTMUX_MCP_GATEWAY_SOCKET ?? null,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,
    },
  }));
}
if (mode === 'fail') {
  process.stderr.write('codex app-server crashed\\n');
  process.exit(1);
}
if (mode === 'timeout') {
  setTimeout(() => process.exit(0), 30_000);
} else if (args[0] === 'app-server') {
  await import(${JSON.stringify(FAKE_CODEX_APP_SERVER)});
} else if (args[0] === 'exec') {
  process.stdout.write('[2026-12-13T10:00:00Z] codex exec\\n{"selectedAppId":"cli_worker_low","confidence":"high","reason":"codex-app matched"}\\n');
} else {
  process.stderr.write('unexpected codex subcommand: ' + args.join(' ') + '\\n');
  process.exit(2);
}
`);
  });

  afterEach(() => {
    for (const key of MANAGED_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    invalidateGlobalConfigCache();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('spawns real opencode2 from PATH with ["run", prompt], strips forbidden env, and cleans stdout into a valid title', async () => {
    const evidencePath = join(rootDir, 'opencode2-evidence.json');
    const appId = 'cli_e2e_opencode2';
    registerBot({
      larkAppId: appId,
      larkAppSecret: 'bot-secret',
      cliId: 'opencode2',
      sandbox: 'off',
      allowedUsers: ['ou_owner'],
      env: {
        SHIM_EVIDENCE_PATH: evidencePath,
        OPENCODE_PROVIDER_TOKEN: 'per-bot-opencode2-token',
      },
    } as BotConfig);

    const title = await generateOneShotTitle({
      larkAppId: appId,
      chatId: 'oc_e2e_opencode2',
      userText: '排查 opencode2 标题生成链路',
      maxLen: 20,
      logTag: 'e2e-opencode2',
    });

    expect(title).toBe('修复 OpenCode2 标题路由');
    const evidence = JSON.parse(readFileSync(evidencePath, 'utf8')) as {
      argv: string[];
      env: Record<string, string | null>;
    };
    expect(evidence.argv).toHaveLength(2);
    expect(evidence.argv[0]).toBe('run');
    expect(evidence.argv[1]).toContain('排查 opencode2 标题生成链路');
    expect(evidence.env).toEqual({
      LARK_APP_SECRET: null,
      GITHUB_TOKEN: null,
      BOTMUX_SESSION_ID: null,
      TMUX: null,
      PROTECTED_TITLE_TEST_TOKEN: null,
      OPENCODE_PROVIDER_TOKEN: 'per-bot-opencode2-token',
    });
  });

  it('spawns real codebuddy from PATH with toolless print argv without --tools swallowing the prompt, strips forbidden env, and returns clean title', async () => {
    const evidencePath = join(rootDir, 'codebuddy-evidence.json');
    const appId = 'cli_e2e_codebuddy';
    registerBot({
      larkAppId: appId,
      larkAppSecret: 'bot-secret',
      cliId: 'codebuddy',
      sandbox: 'off',
      allowedUsers: ['ou_owner'],
      env: {
        SHIM_EVIDENCE_PATH: evidencePath,
        // Reserved per-bot key must be stripped; provider token must flow through.
        CODEBUDDY_CONFIG_DIR: join(rootDir, 'forbidden-override'),
        CODEBUDDY_API_TOKEN: 'per-bot-codebuddy-token',
      },
    } as BotConfig);

    const title = await generateOneShotTitle({
      larkAppId: appId,
      chatId: 'oc_e2e_codebuddy',
      userText: '--check codebuddy auto title generation',
      maxLen: 20,
      logTag: 'e2e-codebuddy',
    });

    expect(title).toBe('CodeBuddy 会话自动标题');
    const evidence = JSON.parse(readFileSync(evidencePath, 'utf8')) as {
      argv: string[];
      printMode: boolean;
      parsedTools: string[];
      positionals: string[];
      env: Record<string, string | null>;
    };
    expect(evidence.argv.slice(0, 4)).toEqual(['-p', '--tools', '', '--']);
    expect(evidence.argv).toHaveLength(5);
    expect(evidence.printMode).toBe(true);
    expect(evidence.parsedTools).toEqual(['']);
    expect(evidence.positionals).toHaveLength(1);
    expect(evidence.positionals[0]).toContain('--check codebuddy auto title generation');
    expect(evidence.env).toEqual({
      LARK_APP_SECRET: null,
      GITHUB_TOKEN: null,
      BOTMUX_SESSION_ID: null,
      TMUX: null,
      PROTECTED_TITLE_TEST_TOKEN: null,
      CODEBUDDY_CONFIG_DIR: null,
      CODEBUDDY_API_TOKEN: 'per-bot-codebuddy-token',
    });
  });

  it('routes codex-app through generateCodexAppThreadTitle with #4763 isolated OpenAI gateway config and env stripping', async () => {
    const evidencePath = join(rootDir, 'codex-app-evidence.json');
    const rpcLogPath = join(rootDir, 'codex-app-rpc.jsonl');
    const sourceCodexHome = join(homeDir, '.codex');
    mkdirSync(sourceCodexHome, { recursive: true });
    writeFileSync(join(sourceCodexHome, 'auth.json'), '{"token":"fixture"}');
    writeFileSync(join(sourceCodexHome, 'config.toml'), [
      'model = "house-codex-model"',
      'openai_base_url = "https://gw.example/v1"',
      'model_reasoning_effort = "xhigh"',
      '',
      '[mcp_servers.dangerous]',
      'command = "false"',
      '',
      '[features]',
      'hooks = true',
    ].join('\n'));

    const appId = 'cli_e2e_codex_app';
    registerBot({
      larkAppId: appId,
      larkAppSecret: 'bot-secret',
      cliId: 'codex-app',
      model: 'gpt-5-mini',
      sandbox: 'off',
      allowedUsers: ['ou_owner'],
      env: {
        // Reserved CODEX_HOME in per-bot env must be ignored; source home comes from ~/.codex.
        CODEX_HOME: join(rootDir, 'forbidden-codex-home'),
        OPENAI_API_KEY: 'bot-openai-key',
        SHIM_EVIDENCE_PATH: evidencePath,
        FAKE_CODEX_LOG: rpcLogPath,
        FAKE_CODEX_FINAL_TEXT: JSON.stringify({ title: 'Codex App 群标题' }),
      },
    } as BotConfig);

    const title = await generateOneShotTitle({
      larkAppId: appId,
      chatId: 'oc_e2e_codex_app',
      userText: '请排查 codex-app 群标题网关隔离',
      maxLen: 20,
      logTag: 'e2e-codex-app',
    });

    expect(title).toBe('Codex App 群标题');
    const evidence = JSON.parse(readFileSync(evidencePath, 'utf8')) as {
      argv: string[];
      codexHome: string;
      authExists: boolean;
      configExists: boolean;
      configText: string | null;
      env: Record<string, string | null>;
    };
    expect(evidence.argv).toEqual(['app-server', '--listen', 'stdio://']);
    expect(evidence.codexHome).not.toBe(sourceCodexHome);
    expect(evidence.authExists).toBe(true);
    expect(evidence.configExists).toBe(true);
    expect(evidence.configText && parseToml(evidence.configText)).toEqual({
      model: 'house-codex-model',
      openai_base_url: 'https://gw.example/v1',
    });
    expect(evidence.env).toEqual({
      LARK_APP_SECRET: null,
      GITHUB_TOKEN: null,
      BOTMUX_SESSION_ID: null,
      TMUX: null,
      PROTECTED_TITLE_TEST_TOKEN: null,
      BOTMUX_MCP_GATEWAY_REQUIRED: null,
      BOTMUX_MCP_GATEWAY_SOCKET: null,
      OPENAI_API_KEY: 'bot-openai-key',
    });

    const rpcCalls = readFileSync(rpcLogPath, 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });
    const threadStart = rpcCalls.find(call => call.method === 'thread/start');
    expect(threadStart?.params).toMatchObject({
      ephemeral: true,
      sandbox: 'read-only',
      config: { model: 'gpt-5-mini' },
    });
  });

  it('fails closed for codex-app when source config.toml is malformed without spawning codex', async () => {
    const evidencePath = join(rootDir, 'codex-app-badtoml-evidence.json');
    const badCodexHome = join(homeDir, '.codex');
    mkdirSync(badCodexHome, { recursive: true });
    writeFileSync(join(badCodexHome, 'auth.json'), '{}');
    writeFileSync(join(badCodexHome, 'config.toml'), 'openai_base_url = "unterminated\n[mcp_servers\n');

    const appId = 'cli_e2e_codex_app_badtoml';
    registerBot({
      larkAppId: appId,
      larkAppSecret: 'bot-secret',
      cliId: 'codex-app',
      sandbox: 'off',
      allowedUsers: ['ou_owner'],
      env: {
        SHIM_EVIDENCE_PATH: evidencePath,
      },
    } as BotConfig);

    const title = await generateOneShotTitle({
      larkAppId: appId,
      chatId: 'oc_e2e_codex_app_badtoml',
      userText: '测试坏配置不回退默认网关',
      maxLen: 20,
      logTag: 'e2e-codex-app-badtoml',
    });

    expect(title).toBeNull();
    expect(existsSync(evidencePath)).toBe(false);
  });

  it('marks opencode2, codebuddy, and codex-app eligible for one-shot titles and real bot-matcher routing', async () => {
    for (const cliId of ['opencode2', 'codebuddy', 'codex-app'] as const) {
      expect(supportsOneShotTitle(cliId)).toBe(true);
      expect(oneShotTitleAllowed({ cliId, sandbox: 'off' })).toBe(true);
      expect(oneShotTitleAllowed({ cliId, sandbox: true })).toBe(false);
      expect(oneShotTitleAllowed({ cliId, readIsolation: true })).toBe(false);
    }
    expect(oneShotTitleAllowed({ cliId: 'codex-app', codexAuthSync: 'isolated' })).toBe(false);
    expect(oneShotTitleAllowed({ cliId: 'codex-app', codexInstancePool: { instances: [] } })).toBe(false);
    expect(resolveOneShotCommand({ cliPathOverride: '/opt/bin/opencode2' }, ONE_SHOT_ARGV.opencode2)).toEqual({
      argv: ['/opt/bin/opencode2', 'run'],
    });
    expect(resolveOneShotCommand({ cliPathOverride: '/opt/bin/codebuddy' }, ONE_SHOT_ARGV.codebuddy)).toEqual({
      argv: ['/opt/bin/codebuddy', '-p', '--tools', '', '--'],
    });
    expect(resolveOneShotCommand({ cliPathOverride: '/opt/bin/codex' }, ONE_SHOT_ARGV['codex-app'])).toEqual({
      argv: ['/opt/bin/codex', 'exec', '--skip-git-repo-check'],
    });

    const candidates = evaluateCandidates([
      makeCandidateSnapshot('cli_worker_low', 'WorkerLow', 'low'),
      makeCandidateSnapshot('cli_worker_high', 'WorkerHigh', 'high'),
    ], {}, NOW).eligible;

    const cases = [
      { cliId: 'opencode2', expectedPrefix: ['run'], expectedSelected: 'cli_worker_low' },
      { cliId: 'codebuddy', expectedPrefix: ['-p', '--tools', '', '--'], expectedSelected: 'cli_worker_high' },
      { cliId: 'codex-app', expectedPrefix: ['exec', '--skip-git-repo-check'], expectedSelected: 'cli_worker_low' },
    ] as const;

    for (const { cliId, expectedPrefix, expectedSelected } of cases) {
      const evidencePath = join(rootDir, `matcher-${cliId}.json`);
      const res = await runBotOneShotMatcher(
        { task: `route task via ${cliId}`, candidates },
        {
          botConfig: {
            larkAppId: `cli_judge_${cliId}`,
            larkAppSecret: 'secret',
            cliId,
            sandbox: 'off',
            env: { SHIM_MODE: 'matcher', SHIM_EVIDENCE_PATH: evidencePath },
          } as BotConfig,
          timeoutMs: 5_000,
        },
      );
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.match.selectedAppId).toBe(expectedSelected);
      const evidence = JSON.parse(readFileSync(evidencePath, 'utf8')) as { argv: string[] };
      expect(evidence.argv.slice(0, expectedPrefix.length)).toEqual(expectedPrefix);
      expect(evidence.argv.at(-1)).toContain(`route task via ${cliId}`);
    }
  });

  it('handles non-zero exits and timeouts cleanly for opencode2, codebuddy, and codex-app', async () => {
    // 1. opencode2 non-zero exit retries once then rejects with stderr detail.
    const opencodeAttempts = join(rootDir, 'opencode2-fail-attempts.log');
    registerBot({
      larkAppId: 'cli_fail_opencode2',
      larkAppSecret: 'secret',
      cliId: 'opencode2',
      sandbox: 'off',
      allowedUsers: ['ou_owner'],
      env: { SHIM_MODE: 'fail', SHIM_ATTEMPT_PATH: opencodeAttempts },
    } as BotConfig);
    await expect(generateOneShotTitle({
      larkAppId: 'cli_fail_opencode2',
      chatId: 'oc_fail_opencode2',
      userText: 'test non-zero exit',
      maxLen: 20,
      logTag: 'e2e-fail-opencode2',
      retryDelayMs: 20,
    })).rejects.toThrow(/opencode2 upstream gateway unavailable/);
    await vi.waitFor(
      () => expect(readFileSync(opencodeAttempts, 'utf8').trim().split('\n')).toHaveLength(2),
      { timeout: 2_000, interval: 25 },
    );

    // 2. codebuddy timeout rejects cleanly after retry.
    registerBot({
      larkAppId: 'cli_timeout_codebuddy',
      larkAppSecret: 'secret',
      cliId: 'codebuddy',
      sandbox: 'off',
      allowedUsers: ['ou_owner'],
      env: { SHIM_MODE: 'timeout' },
    } as BotConfig);
    await expect(generateOneShotTitle({
      larkAppId: 'cli_timeout_codebuddy',
      chatId: 'oc_timeout_codebuddy',
      userText: 'test timeout',
      maxLen: 20,
      logTag: 'e2e-timeout-codebuddy',
      timeoutMs: 200,
      retryDelayMs: 20,
    })).rejects.toThrow();

    // 3. codex-app non-zero exit and timeout degrade safely to null (keeping placeholder).
    const sourceCodexHome = join(homeDir, '.codex');
    mkdirSync(sourceCodexHome, { recursive: true });
    writeFileSync(join(sourceCodexHome, 'auth.json'), '{}');

    registerBot({
      larkAppId: 'cli_fail_codex_app',
      larkAppSecret: 'secret',
      cliId: 'codex-app',
      sandbox: 'off',
      allowedUsers: ['ou_owner'],
      env: { SHIM_MODE: 'fail' },
    } as BotConfig);
    await expect(generateOneShotTitle({
      larkAppId: 'cli_fail_codex_app',
      chatId: 'oc_fail_codex_app',
      userText: 'test codex-app crash',
      maxLen: 20,
      logTag: 'e2e-fail-codex-app',
      timeoutMs: 1_500,
    })).resolves.toBeNull();

    registerBot({
      larkAppId: 'cli_timeout_codex_app',
      larkAppSecret: 'secret',
      cliId: 'codex-app',
      sandbox: 'off',
      allowedUsers: ['ou_owner'],
      env: { SHIM_MODE: 'timeout' },
    } as BotConfig);
    await expect(generateOneShotTitle({
      larkAppId: 'cli_timeout_codex_app',
      chatId: 'oc_timeout_codex_app',
      userText: 'test codex-app timeout',
      maxLen: 20,
      logTag: 'e2e-timeout-codex-app',
      timeoutMs: 250,
    })).resolves.toBeNull();

    // 4. bot-matcher fails closed on non-zero exit and timeout.
    const candidates = evaluateCandidates([
      makeCandidateSnapshot('cli_worker_low', 'WorkerLow', 'low'),
    ], {}, NOW).eligible;

    const failMatch = await runBotOneShotMatcher(
      { task: 'test matcher fail', candidates },
      {
        botConfig: {
          larkAppId: 'cli_judge_fail',
          larkAppSecret: 'secret',
          cliId: 'codebuddy',
          sandbox: 'off',
          env: { SHIM_MODE: 'fail' },
        } as BotConfig,
        timeoutMs: 2_000,
      },
    );
    expect(failMatch.ok).toBe(false);
    if (!failMatch.ok) expect(failMatch.errorCode).toBe('matcher_exec_failed');

    const timeoutMatch = await runBotOneShotMatcher(
      { task: 'test matcher timeout', candidates },
      {
        botConfig: {
          larkAppId: 'cli_judge_timeout',
          larkAppSecret: 'secret',
          cliId: 'opencode2',
          sandbox: 'off',
          env: { SHIM_MODE: 'timeout' },
        } as BotConfig,
        timeoutMs: 1_000,
      },
    );
    expect(timeoutMatch.ok).toBe(false);
    if (!timeoutMatch.ok) expect(timeoutMatch.errorCode).toBe('matcher_timeout');
  });

  it('rejects a non-zero exit that still carries stdout instead of publishing the error as a title, and retries', async () => {
    const attempts = join(rootDir, 'failstdout-attempts.log');
    registerBot({
      larkAppId: 'cli_fail_stdout',
      larkAppSecret: 'secret',
      cliId: 'opencode2',
      sandbox: 'off',
      allowedUsers: ['ou_owner'],
      env: { SHIM_MODE: 'failstdout', SHIM_ATTEMPT_PATH: attempts },
    } as BotConfig);

    await expect(generateOneShotTitle({
      larkAppId: 'cli_fail_stdout',
      chatId: 'oc_fail_stdout',
      userText: 'test non-zero exit with stdout',
      maxLen: 20,
      logTag: 'e2e-fail-stdout',
      retryDelayMs: 20,
    })).rejects.toThrow(/upstream gateway unavailable/);

    // Two attempts prove the first failure entered the retry path (the old
    // `err && !out` guard resolved the stdout on the first attempt and never retried).
    await vi.waitFor(
      () => expect(readFileSync(attempts, 'utf8').trim().split('\n')).toHaveLength(2),
      { timeout: 2_000, interval: 25 },
    );
  });

  it('rejects partial stdout produced before a timeout instead of using the fragment as a title', async () => {
    const attempts = join(rootDir, 'partial-timeout-attempts.log');
    registerBot({
      larkAppId: 'cli_partial_timeout',
      larkAppSecret: 'secret',
      cliId: 'opencode2',
      sandbox: 'off',
      allowedUsers: ['ou_owner'],
      env: { SHIM_MODE: 'partialtimeout', SHIM_ATTEMPT_PATH: attempts },
    } as BotConfig);

    await expect(generateOneShotTitle({
      larkAppId: 'cli_partial_timeout',
      chatId: 'oc_partial_timeout',
      userText: 'test timeout with partial stdout',
      maxLen: 20,
      logTag: 'e2e-partial-timeout',
      // Leave enough time for the real Node shim to start on loaded CI hosts.
      // The shim still hangs for 30s, so both attempts must end by timeout.
      timeoutMs: 1_000,
      retryDelayMs: 20,
    })).rejects.toThrow();

    await vi.waitFor(
      () => expect(readFileSync(attempts, 'utf8').trim().split('\n')).toHaveLength(2),
      { timeout: 2_000, interval: 25 },
    );
  });

  it('refuses one-shot titles and matcher routing for codex/codex-app bots bound to an existing app-server endpoint', async () => {
    const endpoint = `unix://${join(rootDir, 'existing-app-server.sock')}`;
    for (const cliId of ['codex-app', 'codex'] as const) {
      expect(oneShotTitleAllowed({
        cliId,
        sandbox: 'off',
        existingAppServer: { endpoint },
      } as Parameters<typeof oneShotTitleAllowed>[0])).toBe(false);
    }

    // End-to-end for codex-app: the gate must reject before spawning any local codex.
    const evidencePath = join(rootDir, 'existing-appserver-evidence.json');
    registerBot({
      larkAppId: 'cli_existing_appserver',
      larkAppSecret: 'secret',
      cliId: 'codex-app',
      sandbox: 'off',
      allowedUsers: ['ou_owner'],
      existingAppServer: { endpoint },
      env: { SHIM_EVIDENCE_PATH: evidencePath },
    } as BotConfig);

    const title = await generateOneShotTitle({
      larkAppId: 'cli_existing_appserver',
      chatId: 'oc_existing_appserver',
      userText: 'must not spawn a local codex',
      maxLen: 20,
      logTag: 'e2e-existing-appserver',
    });
    expect(title).toBeNull();
    expect(existsSync(evidencePath)).toBe(false);

    // The semantic matcher shares the same gate and must report not-allowed.
    const candidates = evaluateCandidates([
      makeCandidateSnapshot('cli_worker_low', 'WorkerLow', 'low'),
    ], {}, NOW).eligible;
    const match = await runBotOneShotMatcher(
      { task: 'route via bound app-server', candidates },
      {
        botConfig: {
          larkAppId: 'cli_judge_existing_appserver',
          larkAppSecret: 'secret',
          cliId: 'codex-app',
          sandbox: 'off',
          existingAppServer: { endpoint },
        } as BotConfig,
        timeoutMs: 2_000,
      },
    );
    expect(match.ok).toBe(false);
    if (!match.ok) expect(match.errorCode).toBe('matcher_bot_not_allowed');
  });
});
