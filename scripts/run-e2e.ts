#!/usr/bin/env tsx
/**
 * Run the migrated Feishu scenarios with Midscene Test. Each invocation gets
 * an isolated result directory so the report dashboard can group historical
 * runs without mixing logs, screenshots, or HTML reports.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { sweepOrphanSchedTasks } from '../test/e2e-browser/schedule-cleanup.js';
import { e2eWorkerAdmissionEnv } from '../test/e2e-browser/e2e-daemon-env.js';

const groupUrl = process.env.FEISHU_TEST_GROUP_URL;
if (groupUrl) {
  const url = new URL(groupUrl);
  if (/^\/next\/messenger\/?$/.test(url.pathname)) {
    throw new Error(
      'FEISHU_TEST_GROUP_URL points to Messenger home. Configure a direct link to the real Botmux test group containing the Feishu bots.',
    );
  }
}

const ts = new Date()
  .toISOString()
  .replace('T', '_')
  .replace(/\..+$/, '')
  .replace(/:/g, '-');

const runDir = `midscene_run/runs/${ts}`;
process.env.MIDSCENE_RUN_DIR = runDir;

console.log(`[run-e2e] MIDSCENE_RUN_DIR=${runDir}`);

try {
  const removed = await sweepOrphanSchedTasks(1);
  if (removed.length > 0) {
    console.warn(
      `[run-e2e] swept ${removed.length} orphan schedule task(s): ${removed.join(', ')}`,
    );
  }
} catch (error) {
  console.warn(`[run-e2e] schedule sweep skipped: ${(error as Error).message}`);
}

let mockServer: import('../test/helpers/mock-llm-server/index.js').MockLlmServer | null = null;
const useMockLlm = process.argv.includes('--mock-llm') || process.env.BOTMUX_MOCK_LLM === 'true' || process.env.BOTMUX_MOCK_LLM === '1';
let mockServerBaseUrl: string | null = null;
let previousCodexConfig: string | null = null;
let codexConfigPathToRestore: string | null = null;

if (useMockLlm) {
  const { MockLlmServer } = await import('../test/helpers/mock-llm-server/index.js');
  const port = Number(process.env.MOCK_LLM_PORT ?? 9999);
  const mode = (process.env.MOCK_LLM_MODE ?? 'synthetic') as any;
  mockServer = new MockLlmServer({ port, mode, verbose: true });
  const { baseUrl } = await mockServer.start();
  mockServerBaseUrl = baseUrl;
  console.log(`[run-e2e] Mock LLM Server started at ${baseUrl} (mode=${mode})`);
  process.env.ANTHROPIC_BASE_URL = baseUrl;
  process.env.ANTHROPIC_AUTH_TOKEN = 'mock-test-key';
  process.env.ANTHROPIC_API_KEY = 'mock-test-key';
  process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  process.env.OPENAI_BASE_URL = `${baseUrl}/v1`;
  process.env.OPENAI_API_KEY = 'mock-test-key';

  const { homedir } = await import('node:os');
  const { join } = await import('node:path');
  const { readFileSync, writeFileSync, mkdirSync } = await import('node:fs');
  const claudeSettingsDir = join(homedir(), '.claude');
  const claudeSettingsPath = join(claudeSettingsDir, 'settings.json');
  try {
    mkdirSync(claudeSettingsDir, { recursive: true });
    let settings: Record<string, any> = {};
    if (existsSync(claudeSettingsPath)) {
      try { settings = JSON.parse(readFileSync(claudeSettingsPath, 'utf8')); } catch {}
    }
    settings.skipDangerousModePermissionPrompt = true;
    settings.permissions = { defaultMode: 'bypassPermissions' };
    settings.env = {
      ...(settings.env || {}),
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_AUTH_TOKEN: 'mock-test-key',
      ANTHROPIC_API_KEY: 'mock-test-key',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    };
    writeFileSync(claudeSettingsPath, JSON.stringify(settings, null, 2), 'utf8');
  } catch {}

  const codexDir = join(homedir(), '.codex');
  const codexConfigPath = join(codexDir, 'config.toml');
  try {
    mkdirSync(codexDir, { recursive: true });
    if (existsSync(codexConfigPath)) {
      previousCodexConfig = readFileSync(codexConfigPath, 'utf8');
      codexConfigPathToRestore = codexConfigPath;
    }
    let baseConfig = previousCodexConfig || '';
    baseConfig = baseConfig
      .replace(/^model\s*=.*$/m, '')
      .replace(/^model_provider\s*=.*$/m, '')
      .replace(/^check_for_update_on_startup\s*=.*$/m, '');

    const hasProjectsStar = baseConfig.includes('[projects."*"]');
    const hasMockProvider = baseConfig.includes('[model_providers.mock]');

    let newConfig = `model = "gpt-5.5"\nmodel_provider = "mock"\ncheck_for_update_on_startup = false\n\n` + baseConfig.trimStart();
    if (!hasMockProvider) {
      newConfig += `\n[model_providers.mock]\nname = "MockLLM"\nbase_url = "${baseUrl}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n`;
    } else {
      newConfig = newConfig.replace(
        /(\[model_providers\.mock\][\s\S]*?base_url\s*=\s*)[^\r\n]+/,
        `$1"${baseUrl}/v1"`,
      );
    }
    if (!hasProjectsStar) {
      newConfig += `\n[projects."*"]\ntrust_level = "trusted"\n`;
    }
    writeFileSync(codexConfigPath, newConfig, 'utf8');
  } catch {}
}

/**
 * Bot env that points a public CLI at the mock (verified per CLI against the
 * mock: OpenCode, Kimi, Antigravity). Pi, Oh My Pi and Grok read the mock from
 * config files under $HOME that the workflow writes (they have no env form),
 * so they need nothing here.
 */
function mockCliEnv(cliId: string, baseUrl: string): Record<string, string> | null {
  switch (cliId) {
    case 'opencode':
      // OPENAI_BASE_URL alone selects the built-in openai provider, which
      // speaks the Responses API and loops without ever calling a tool.
      return {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          $schema: 'https://opencode.ai/config.json',
          model: 'mock/mock-model',
          autoupdate: false,
          share: 'disabled',
          provider: {
            mock: {
              npm: '@ai-sdk/openai-compatible',
              name: 'Mock LLM',
              options: { baseURL: `${baseUrl}/v1`, apiKey: 'mock-test-key' },
              models: { 'mock-model': { name: 'Mock Model', tool_call: true } },
            },
          },
        }),
        OPENCODE_DISABLE_AUTOUPDATE: '1',
      };
    case 'kimi':
      return {
        KIMI_MODEL_NAME: 'mock-model',
        KIMI_MODEL_API_KEY: 'mock-test-key',
        KIMI_MODEL_PROVIDER_TYPE: 'anthropic',
        KIMI_MODEL_BASE_URL: baseUrl,
        KIMI_MODEL_CAPABILITIES: 'tool_use',
        // Without it Kimi fetches a newer release in the background, which asks
        // to trust the folder on its next start.
        KIMI_CODE_NO_AUTO_UPDATE: '1',
        KIMI_DISABLE_TELEMETRY: '1',
      };
    case 'antigravity':
      // With the workflow's settings.json (modelProvider "gemini") agy talks
      // to the Gemini API at GOOGLE_GEMINI_BASE_URL with this key, no Google
      // sign-in. agy compares this var to the literal string "true" (the
      // "1"/"TRUE" forms spawned its background updater on 1.4.12); the
      // literal "true" keeps the pinned binary untouched on 1.5.32/1.6.0,
      // re-verified against the MockLlmServer with a real PTY two-turn run.
      return {
        GEMINI_API_KEY: 'mock-test-key',
        GOOGLE_GEMINI_BASE_URL: baseUrl,
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      };
    case 'pi':
      return { PI_SKIP_VERSION_CHECK: '1' };
    default:
      return null;
  }
}

const daemonChildren: import('node:child_process').ChildProcess[] = [];
/** Temp working directories minted for sandboxed test bots; removed in cleanup(). */
const sandboxWorkDirs: string[] = [];
const startDaemon =
  process.argv.includes('--start-daemon') ||
  process.env.BOTMUX_START_DAEMON === 'true' ||
  process.env.BOTMUX_START_DAEMON === '1';

if (startDaemon) {
  const botsConfig =
    process.env.BOTS_CONFIG ||
    (existsSync('test-bots.json') ? 'test-bots.json' : undefined);
  if (botsConfig) {
    process.env.BOTS_CONFIG = botsConfig;
    const { loadBotConfigs } = await import('../src/bot-registry.js');
    const { resolveBunExecutable } = await import('../test/helpers/ts-runner.js');
    const bunBin = resolveBunExecutable() ?? 'bun';
    const { homedir } = await import('node:os');
    const { join } = await import('node:path');
    const { readFileSync, writeFileSync } = await import('node:fs');
    try {
      const raw = readFileSync(botsConfig, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        let changed = false;
        const { sandboxSecretPaths, planSandboxBotConfig } = await import('../test/helpers/mock-llm-server/sandbox-probe.js');
        const { mkdtempSync } = await import('node:fs');
        const { tmpdir } = await import('node:os');
        for (const b of parsed) {
          const sandboxPlan = planSandboxBotConfig(b, {
            existsSync,
            makeTempWorkDir: () => {
              const dir = mkdtempSync(join(tmpdir(), 'botmux-sbx-work-'));
              sandboxWorkDirs.push(dir);
              return dir;
            },
            cwd: process.cwd(),
            joinPath: join,
            secretPaths: sandboxSecretPaths(),
          });
          if (sandboxPlan.workingDir !== undefined && sandboxPlan.workingDir !== b.workingDir) {
            b.workingDir = sandboxPlan.workingDir;
            changed = true;
          }
          if (
            sandboxPlan.workingDirs !== undefined &&
            (b.workingDirs?.length !== 1 || b.workingDirs[0] !== sandboxPlan.workingDirs[0])
          ) {
            b.workingDirs = sandboxPlan.workingDirs;
            changed = true;
          }
          if (sandboxPlan.defaultWorkingDir !== undefined && sandboxPlan.defaultWorkingDir !== b.defaultWorkingDir) {
            b.defaultWorkingDir = sandboxPlan.defaultWorkingDir;
            changed = true;
          }
          if (sandboxPlan.defaultOncallWorkingDir !== undefined && b.defaultOncall?.workingDir !== undefined) {
            b.defaultOncall = { ...b.defaultOncall, workingDir: sandboxPlan.defaultOncallWorkingDir };
            changed = true;
          }
          if (sandboxPlan.sandboxPaths) {
            b.sandboxPaths = { ...(b.sandboxPaths ?? {}), deny: sandboxPlan.sandboxPaths.deny };
            changed = true;
          }
          if (b.p2pMode !== 'thread') {
            b.p2pMode = 'thread';
            changed = true;
          }
          // DM group-mode cases find the session group by name. The default
          // AI title would rename it (and ask the mock model for one).
          if (b.sessionGroup?.naming?.mode !== 'truncate') {
            b.sessionGroup = {
              ...(b.sessionGroup ?? {}),
              naming: { ...(b.sessionGroup?.naming ?? {}), mode: 'truncate' },
            };
            changed = true;
          }
          if (useMockLlm && mockServerBaseUrl) {
            b.env = b.env || {};
            if (b.cliId === 'claude-code' || b.cliId === 'claude' || b.cliId === 'aiden') {
              b.env.ANTHROPIC_BASE_URL = mockServerBaseUrl;
              b.env.ANTHROPIC_AUTH_TOKEN = 'mock-test-key';
              b.env.ANTHROPIC_API_KEY = 'mock-test-key';
              b.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
              changed = true;
            } else if (b.cliId === 'codex' || b.cliId === 'coco') {
              b.env.OPENAI_BASE_URL = `${mockServerBaseUrl}/v1`;
              b.env.OPENAI_API_KEY = 'mock-test-key';
              changed = true;
            } else {
              // The public CLIs of the core-clis lane: each reads the mock from
              // its own settings (mockCliEnv). A bot `model` would override the
              // mock model the settings select.
              const env = mockCliEnv(b.cliId, mockServerBaseUrl);
              if (env) {
                Object.assign(b.env, env);
                delete b.model;
                changed = true;
              }
            }
          }
        }
        if (changed) {
          writeFileSync(botsConfig, JSON.stringify(parsed, null, 2), 'utf8');
        }
      }
    } catch {
      /* ignore */
    }

    const bots = loadBotConfigs();
    const cleanupAppIds = bots
      .filter((bot) => bot.apiOnly !== true && !!bot.larkAppId && (!!bot.larkAppSecret || !!bot.clientAssertion))
      .map((bot) => bot.larkAppId);
    if (cleanupAppIds.length > 0) {
      try {
        const { cleanupE2ESessionGroups } = await import('../test/e2e-browser/e2e-group-cleanup.js');
        const report = await cleanupE2ESessionGroups(cleanupAppIds);
        console.log(
          `[run-e2e] historical e2e-sg cleanup: scanned=${report.scanned} matched=${report.matched} ` +
          `disbanded=${report.disbanded} left=${report.left} failed=${report.failed} ` +
          `listFailures=${report.listFailures} remaining=${report.remaining}`,
        );
        if (report.errors.length > 0) {
          console.warn(`[run-e2e] group cleanup continued after errors: ${report.errors.slice(0, 3).join(' | ')}`);
        }
      } catch (error) {
        console.warn(`[run-e2e] historical group cleanup skipped: ${(error as Error).message}`);
      }
    }

    // Clear the shared test account's unread backlog BEFORE spawning the daemon
    // fleet and Midscene. A 2,500+ unread backlog makes the Messenger shell
    // skeleton-load for minutes and cascades into lane timeouts. Pure Playwright
    // DOM work (no vision model); bounded, idempotent and fail-soft. The
    // standalone module also self-skips without storageState/URL.
    const unreadCleanupDisabled =
      process.env.BOTMUX_E2E_UNREAD_CLEANUP === '0'
      || process.env.BOTMUX_E2E_UNREAD_CLEANUP === 'false';
    if (!unreadCleanupDisabled) {
      try {
        const { runFeishuUnreadCleanup } = await import('../test/e2e-browser/feishu-unread-cleanup.js');
        await runFeishuUnreadCleanup();
      } catch (error) {
        // runFeishuUnreadCleanup already fail-softs; keep this as a last guard.
        console.warn(`[run-e2e] unread cleanup skipped: ${(error as Error).message}`);
      }
    }

    const dataDir =
      process.env.BOTMUX_DATA_DIR ?? join(homedir(), '.botmux', 'data');
    if (!existsSync(dataDir)) {
      mkdirSync(dataDir, { recursive: true });
    }

    console.log(
      `[run-e2e] Spawning test daemon(s) for ${bots.length} bot(s) from ${botsConfig} using ${bunBin}...`,
    );
    for (let i = 0; i < bots.length; i++) {
      const proc = spawn(bunBin, ['src/index-daemon.ts'], {
        env: {
          ...process.env,
          // The E2E runner shares RAM with Chromium + the mock LLM; the
          // production reserve gate must not block these test-only workers.
          ...e2eWorkerAdmissionEnv(process.env),
          BOTMUX_BOT_INDEX: String(i),
          BOTMUX_DAEMON_IPC_BASE_PORT:
            process.env.BOTMUX_DAEMON_IPC_BASE_PORT ?? '17950',
          BOTMUX_WEB_PROXY_BASE_PORT:
            process.env.BOTMUX_WEB_PROXY_BASE_PORT ?? '18800',
        },
        stdio: 'inherit',
      });
      daemonChildren.push(proc);
    }
    // Allow daemons to connect to Feishu WebSocket gateway
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}

const forwardedArgs = process.argv
  .slice(2)
  .filter((arg) => arg !== '--mock-llm' && arg !== '--start-daemon');

const child = spawn(
  'midscene-test',
  ['--config', 'test/e2e-browser/midscene.config.ts', 'test/e2e-browser', '--result-dir', runDir, ...forwardedArgs],
  { stdio: 'inherit', env: process.env, shell: false },
);

const cleanup = async () => {
  for (const dc of daemonChildren) {
    try {
      dc.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
  for (const dc of daemonChildren) {
    try {
      if (!dc.killed) dc.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  }
  // Daemons are gone, so the sandboxed bots' temp working directories are safe
  // to remove (recursive: the lane writes probe files into them).
  for (const dir of sandboxWorkDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  if (mockServer) {
    await mockServer.stop();
  }
  if (previousCodexConfig !== null && codexConfigPathToRestore) {
    try {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(codexConfigPathToRestore, previousCodexConfig, 'utf8');
    } catch {
      /* ignore */
    }
  }
};

child.on('exit', async (code, signal) => {
  await cleanup();
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});

process.on('SIGINT', async () => {
  await cleanup();
  process.exit(130);
});
process.on('SIGTERM', async () => {
  await cleanup();
  process.exit(143);
});

