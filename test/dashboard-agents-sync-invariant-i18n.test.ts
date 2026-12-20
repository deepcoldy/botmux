import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  agentPushRequests,
  type AgentBotSnapshot,
  type AgentSectionsConfig,
} from '../src/dashboard/agent-profiles-model.js';
import { syncAgentToBot } from '../src/dashboard/web/agents-api.js';
import { summarizeSync } from '../src/dashboard/web/agents-page.js';
import { CONFIG_INVARIANT_TEXT_KEYS, configErrorText } from '../src/dashboard/web/bot-defaults-save.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import {
  botConfigInvariantError,
  zeroPromptBackendChangeError,
  type BotConfigInvariantError,
} from '../src/services/bot-config-invariants.js';

type ZeroPromptBackendError = NonNullable<ReturnType<typeof zeroPromptBackendChangeError>>;
type ReachableInvariantCode = BotConfigInvariantError | ZeroPromptBackendError;

const VALID_NETWORK_POLICY = {
  version: 1,
  public: { mode: 'allow' },
  private: { mode: 'block' },
};

const ALL_BOT_CONFIG_INVARIANT_CODES: readonly BotConfigInvariantError[] = [
  'codex_config_home_conflict',
  'codex_browser_requires_codex_app',
  'codex_browser_config_conflict',
  'existing_app_server_sandbox_conflict',
  'invalid_sandbox_network_policy',
  'reply_delivery_unsupported',
  'sandbox_network_policy_requires_local_pty_oncall',
  'zero_prompt_unsupported',
];

const ALL_ZERO_PROMPT_BACKEND_CODES: readonly ZeroPromptBackendError[] = [
  'zero_prompt_zmx_unsupported',
  'zero_prompt_remote_unsupported',
];

const ALL_REACHABLE_INVARIANT_CODES: readonly ReachableInvariantCode[] = [
  ...ALL_BOT_CONFIG_INVARIANT_CODES,
  ...ALL_ZERO_PROMPT_BACKEND_CODES,
];

interface SyncInvariantScenario {
  code: ReachableInvariantCode;
  endpointSuffix: '/prompt-injection' | '/agent' | '/working-dir-mode' | '/sandbox' | '/backend-type' | '/startup-commands';
  expectedSyncI18nKey: string;
  expectedBotDefaultsI18nKey: string;
  httpStatus: number;
  /** Real bots.json entry as stored on the daemon before the write. */
  diskEntry: Record<string, unknown>;
  /** Snapshot held by the Agents page (may omit daemon-only fields or be slightly stale). */
  snapshot: AgentBotSnapshot;
  /** Agent profile being synced. */
  agent: AgentSectionsConfig;
  /** Mutates a clone of diskEntry the way the daemon IPC route does, and validates with real daemon checks. */
  validateDaemonWrite: (nextEntry: Record<string, unknown>, body: Record<string, unknown>) => string | undefined;
}

const BASE_BOT: AgentBotSnapshot = {
  larkAppId: 'cli_sync',
  online: true,
  cliId: 'claude-code',
  agentSelectionKey: 'claude-code',
  sandboxMode: 'off',
  backendType: 'pty',
  defaultBackendType: 'pty',
  startupCommands: '',
  promptInjection: 'default',
};

const SYNC_INVARIANT_SCENARIOS: readonly SyncInvariantScenario[] = [
  {
    code: 'codex_config_home_conflict',
    endpointSuffix: '/sandbox',
    expectedSyncI18nKey: 'botDefaults.codexConfigHomeConflict',
    expectedBotDefaultsI18nKey: 'botDefaults.codexConfigHomeConflict',
    httpStatus: 400,
    diskEntry: { cliId: 'codex', cliConfigDir: '/tmp/codex-home', backendType: 'pty' },
    snapshot: { ...BASE_BOT, cliId: 'codex', agentSelectionKey: 'codex', cliConfigDir: '/tmp/codex-home' },
    agent: { sandbox: { mode: 'oncall' } },
    validateDaemonWrite: (entry, body) => {
      entry.sandbox = body.mode;
      return botConfigInvariantError(entry);
    },
  },
  {
    code: 'codex_browser_requires_codex_app',
    endpointSuffix: '/startup-commands',
    expectedSyncI18nKey: 'botDefaults.codexBrowserRequiresCodexApp',
    expectedBotDefaultsI18nKey: 'botDefaults.codexBrowserRequiresCodexApp',
    httpStatus: 400,
    diskEntry: { cliId: 'codex', codexBrowser: true },
    snapshot: { ...BASE_BOT, cliId: 'codex', agentSelectionKey: 'codex' },
    agent: { startup: { commands: ['/status'] } },
    validateDaemonWrite: (entry, body) => {
      entry.startupCommands = [String(body.startupCommands)];
      return botConfigInvariantError(entry);
    },
  },
  {
    code: 'codex_browser_config_conflict',
    endpointSuffix: '/sandbox',
    expectedSyncI18nKey: 'botDefaults.codexBrowserConfigConflict',
    expectedBotDefaultsI18nKey: 'botDefaults.codexBrowserConfigConflict',
    httpStatus: 409,
    diskEntry: { cliId: 'codex-app', codexBrowser: { enabled: true } },
    snapshot: { ...BASE_BOT, cliId: 'codex-app', agentSelectionKey: 'codex-app' },
    agent: { sandbox: { mode: 'oncall' } },
    validateDaemonWrite: (entry, body) => {
      entry.sandbox = body.mode;
      return botConfigInvariantError(entry);
    },
  },
  {
    code: 'existing_app_server_sandbox_conflict',
    endpointSuffix: '/sandbox',
    expectedSyncI18nKey: 'botDefaults.existingAppServerSandboxConflict',
    expectedBotDefaultsI18nKey: 'botDefaults.existingAppServerSandboxConflict',
    httpStatus: 409,
    diskEntry: { cliId: 'codex', existingAppServer: { endpoint: 'http://127.0.0.1:4096' } },
    snapshot: { ...BASE_BOT, cliId: 'codex', agentSelectionKey: 'codex' },
    agent: { sandbox: { mode: 'scratch' } },
    validateDaemonWrite: (entry, body) => {
      entry.sandbox = body.mode;
      return botConfigInvariantError(entry);
    },
  },
  {
    code: 'invalid_sandbox_network_policy',
    endpointSuffix: '/working-dir-mode',
    expectedSyncI18nKey: 'agents.syncNetworkPolicyStoredInvalid',
    expectedBotDefaultsI18nKey: 'botDefaults.networkPolicyStoredInvalid',
    httpStatus: 400,
    diskEntry: {
      cliId: 'claude-code',
      sandbox: 'oncall',
      backendType: 'pty',
      sandboxNetworkPolicy: { ...VALID_NETWORK_POLICY, proxy: 'http://example.invalid' },
    },
    snapshot: { ...BASE_BOT, sandboxMode: 'oncall', defaultWorkingDir: null },
    agent: { workspace: { mode: 'default', workingDir: '/repo', autoWorktree: false } },
    validateDaemonWrite: (entry, body) => {
      entry.defaultWorkingDir = body.workingDir;
      return botConfigInvariantError(entry);
    },
  },
  {
    code: 'sandbox_network_policy_requires_local_pty_oncall',
    endpointSuffix: '/backend-type',
    expectedSyncI18nKey: 'agents.syncNetworkPolicyBlocksChange',
    expectedBotDefaultsI18nKey: 'botDefaults.networkPolicyBlocksChange',
    httpStatus: 400,
    diskEntry: {
      cliId: 'claude-code',
      sandbox: 'oncall',
      backendType: 'pty',
      sandboxNetworkPolicy: VALID_NETWORK_POLICY,
    },
    snapshot: { ...BASE_BOT, sandboxMode: 'oncall', backendType: 'pty' },
    agent: { backend: { backendType: 'tmux' } },
    validateDaemonWrite: (entry, body) => {
      entry.backendType = body.backendType;
      return botConfigInvariantError(entry);
    },
  },
  {
    code: 'reply_delivery_unsupported',
    endpointSuffix: '/sandbox',
    expectedSyncI18nKey: 'botDefaults.replyDeliverySaveUnsupported',
    expectedBotDefaultsI18nKey: 'botDefaults.replyDeliverySaveUnsupported',
    httpStatus: 400,
    diskEntry: { cliId: 'cursor', replyDelivery: 'transcript' },
    snapshot: { ...BASE_BOT, cliId: 'cursor', agentSelectionKey: 'cursor' },
    agent: { sandbox: { mode: 'scratch' } },
    validateDaemonWrite: (entry, body) => {
      entry.sandbox = body.mode;
      return botConfigInvariantError(entry);
    },
  },
  {
    code: 'zero_prompt_unsupported',
    endpointSuffix: '/prompt-injection',
    expectedSyncI18nKey: 'agents.syncZeroPromptUnsupported',
    expectedBotDefaultsI18nKey: 'botDefaults.promptInjectionUnsupportedScratch',
    httpStatus: 400,
    // Snapshot lags behind disk (disk was already switched to scratch), so the
    // request reaches /prompt-injection and trips botConfigInvariantError.
    diskEntry: { cliId: 'cursor', sandbox: 'scratch', promptInjection: 'default' },
    snapshot: { ...BASE_BOT, cliId: 'cursor', agentSelectionKey: 'cursor', sandboxMode: 'off', promptInjection: 'default' },
    agent: { promptInjection: { mode: 'none' } },
    validateDaemonWrite: (entry, body) => {
      entry.promptInjection = body.promptInjection;
      return botConfigInvariantError(entry);
    },
  },
  {
    code: 'zero_prompt_zmx_unsupported',
    endpointSuffix: '/backend-type',
    expectedSyncI18nKey: 'botDefaults.promptInjectionUnsupportedZmx',
    expectedBotDefaultsI18nKey: 'botDefaults.promptInjectionUnsupportedZmx',
    httpStatus: 400,
    // Disk has promptInjection=none while the page snapshot is stale (default),
    // so syncAgentToBot sends PUT /backend-type and daemon's zeroPromptBackendChangeError rejects it.
    diskEntry: { cliId: 'antigravity', backendType: 'tmux', promptInjection: 'none' },
    snapshot: { ...BASE_BOT, cliId: 'antigravity', agentSelectionKey: 'antigravity', backendType: 'tmux', promptInjection: 'default' },
    agent: { backend: { backendType: 'zmx' } },
    validateDaemonWrite: (entry, body) => zeroPromptBackendChangeError(
      entry as { cliId?: string; backendType?: string; promptInjection?: string },
      entry.cliId as string,
      body.backendType as string,
      'pty',
    ),
  },
  {
    code: 'zero_prompt_remote_unsupported',
    endpointSuffix: '/agent',
    expectedSyncI18nKey: 'botDefaults.promptInjectionUnsupportedCli',
    expectedBotDefaultsI18nKey: 'botDefaults.promptInjectionUnsupportedCli',
    httpStatus: 400,
    // Disk has promptInjection=none while snapshot is stale; PUT /agent switches
    // to a remote CLI and daemon's zeroPromptBackendChangeError rejects it.
    diskEntry: { cliId: 'claude-code', backendType: 'pty', promptInjection: 'none' },
    snapshot: { ...BASE_BOT, cliId: 'claude-code', agentSelectionKey: 'claude-code', promptInjection: 'default' },
    agent: { exec: { cliId: 'mojo', model: '', reasoningEffort: '', configDir: '' } },
    validateDaemonWrite: (entry, body) => zeroPromptBackendChangeError(
      entry as { cliId?: string; backendType?: string; promptInjection?: string },
      body.cliId as string,
      entry.backendType as string | undefined,
      'pty',
    ),
  },
];

describe('Agents sync & Bot Defaults config-invariant i18n coverage (#4652)', () => {
  // 源码结构护栏(K4)：BotConfigInvariantError 是纯类型联合、没有运行时常量可导入，
  // 只能从联合声明提取全部成员，与场景表逐一比对；守的是「新增不变量错误码必须补翻译
  // 与可达场景」这一机器可校验的一致性，改名/重排联合成员时这里会同步要求更新场景表。
  it('tracks every BotConfigInvariantError member declared in bot-config-invariants.ts', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../src/services/bot-config-invariants.ts', import.meta.url)),
      'utf8',
    );
    const block = source.match(/export type BotConfigInvariantError\s*=\s*([\s\S]*?);/);
    expect(block, 'expected BotConfigInvariantError union declaration').not.toBeNull();
    const declaredCodes = [...block![1]!.matchAll(/'([a-z0-9_]+)'/g)].map(m => m[1]).sort();
    expect(declaredCodes).toEqual([...ALL_BOT_CONFIG_INVARIANT_CODES].sort());
    expect(SYNC_INVARIANT_SCENARIOS.map(s => s.code).sort()).toEqual([...ALL_REACHABLE_INVARIANT_CODES].sort());
  });

  it('covers all 6 agentPushRequests endpoints across the reachability scenarios', () => {
    const fullPlan = agentPushRequests({
      exec: { cliId: 'codex', model: '', reasoningEffort: '', configDir: '' },
      workspace: { mode: 'default', workingDir: '/repo', autoWorktree: false },
      sandbox: { mode: 'oncall' },
      backend: { backendType: 'pty' },
      startup: { commands: ['/status'] },
      promptInjection: { mode: 'none' },
    }, 'cli_sync');
    const allEndpoints = fullPlan.map(req => req.url.replace(/^\/api\/bots\/cli_sync/, '')).sort();
    const coveredEndpoints = [...new Set(SYNC_INVARIANT_SCENARIOS.map(s => s.endpointSuffix))].sort();
    expect(coveredEndpoints).toEqual(allEndpoints);
  });

  it.each(
    SYNC_INVARIANT_SCENARIOS.flatMap(scenario => (['zh', 'en'] as const).map(locale => [scenario.code, locale, scenario] as const)),
  )('translates daemon %s rejection through syncAgentToBot -> summarizeSync without leaking raw codes (%s)', async (code, locale, scenario) => {
    const tr = createDashboardTranslator(locale);
    const expectedReason = tr(scenario.expectedSyncI18nKey);
    expect(expectedReason, `missing ${locale} translation for ${scenario.expectedSyncI18nKey}`).not.toBe(scenario.expectedSyncI18nKey);
    expect(expectedReason).not.toContain(code);

    const send = vi.fn(async (_method: string, url: string, body?: Record<string, unknown>) => {
      expect(url).toBe(`/api/bots/${scenario.snapshot.larkAppId}${scenario.endpointSuffix}`);
      const candidate = structuredClone(scenario.diskEntry);
      const daemonCode = scenario.validateDaemonWrite(candidate, body ?? {});
      expect(daemonCode).toBe(code);
      // Mirror PUT /api/bot-agent returning `{ ok: false, error, message: error }`
      // vs other routes returning `{ ok: false, error }`.
      const responseBody = scenario.endpointSuffix === '/agent'
        ? { ok: false, error: daemonCode, message: daemonCode }
        : { ok: false, error: daemonCode };
      return { ok: false, status: scenario.httpStatus, body: responseBody };
    });

    const result = await syncAgentToBot(scenario.agent, scenario.snapshot, send as any);
    expect(send).toHaveBeenCalledTimes(1);
    expect(result.pushed).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]!.error).toBe(code);

    const summary = summarizeSync(tr, [result], []);
    expect(summary).toEqual({
      text: tr('agents.syncSomeFailed', {
        failed: 1,
        total: 1,
        name: scenario.snapshot.larkAppId,
        reason: expectedReason,
      }),
      ok: false,
    });
    expect(summary.text).not.toContain(code);
  });

  it('syncs Doubao scratch zero injection only to an ACP target bot', async () => {
    const agent: AgentSectionsConfig = {
      sandbox: { mode: 'scratch' }, promptInjection: { mode: 'none' },
    };
    const doubao: AgentBotSnapshot = {
      ...BASE_BOT, cliId: 'doubao', agentSelectionKey: 'doubao', doubaoTransport: 'acp',
    };
    const send = vi.fn(async () => ({ ok: true, status: 200, body: { ok: true } }));
    const accepted = await syncAgentToBot(agent, doubao, send as any);
    expect(accepted.failures).toEqual([]);
    expect(accepted.pushed).toEqual(['sandbox', 'promptInjection']);
    expect(send).toHaveBeenCalledTimes(2);

    const terminalSend = vi.fn();
    const rejected = await syncAgentToBot(agent, { ...doubao, doubaoTransport: 'terminal' }, terminalSend as any);
    expect(rejected.pushed).toEqual([]);
    expect(rejected.failures).toEqual([{ section: 'promptInjection', error: 'zero_prompt_unsupported' }]);
    expect(terminalSend).not.toHaveBeenCalled();
  });

  it.each(['zh', 'en'] as const)('uses location-neutral Bot-settings guidance for network policy errors on Agents page (%s)', (locale) => {
    const tr = createDashboardTranslator(locale);
    for (const key of ['agents.syncNetworkPolicyBlocksChange', 'agents.syncNetworkPolicyStoredInvalid'] as const) {
      const text = tr(key);
      expect(text).not.toBe(key);
      // Agents 页没有「目标 IP 网络策略」控件，不能引用「下方」这类同页相对位置。
      expect(text).not.toMatch(/下方|\bbelow\b/i);
      // 仍要引导到 Bot 配置/设置页；只约束「指向某个 Bot 配置页」这一信息要素，
      // 用词允许同义（配置/设置、settings/config），不钉死某个字面短语，避免
      // 「Bot 设置页」这类等价改写误红；必须带「页/page」，以免误中句中偶然的
      // 「Bot 配置了某策略」。
      if (locale === 'zh') expect(text).toMatch(/Bot\s*(?:配置|设置)页/);
      else expect(text).toMatch(/Bot\s+(?:settings|config(?:uration)?)\s+page/i);
    }
  });

  it.each(['zh', 'en'] as const)('translates every BotConfigInvariantError and zeroPromptBackendChangeError in CONFIG_INVARIANT_TEXT_KEYS (%s)', (locale) => {
    const tr = createDashboardTranslator(locale);
    for (const scenario of SYNC_INVARIANT_SCENARIOS) {
      expect(Object.hasOwn(CONFIG_INVARIANT_TEXT_KEYS, scenario.code)).toBe(true);
      expect(CONFIG_INVARIANT_TEXT_KEYS[scenario.code]).toBe(scenario.expectedBotDefaultsI18nKey);

      const translated = configErrorText(
        { ok: false, status: scenario.httpStatus, body: { ok: false, error: scenario.code } },
        tr,
      );
      const expected = tr(scenario.expectedBotDefaultsI18nKey);
      expect(expected).not.toBe(scenario.expectedBotDefaultsI18nKey);
      expect(translated).toBe(expected);
      expect(translated).not.toContain(scenario.code);
    }
  });

  it('preserves unknown error fallback and ignores Object.prototype keys in summarizeSync', () => {
    const tr = createDashboardTranslator('zh');
    for (const rawError of ['some_unknown_error', 'constructor', 'toString']) {
      const summary = summarizeSync(tr, [{
        larkAppId: 'cli_sync',
        pushed: [],
        failures: [{ section: 'sandbox', error: rawError }],
        warnings: [],
        closedSessions: 0,
        residualSessions: 0,
      }], []);
      expect(summary).toEqual({
        text: tr('agents.syncSomeFailed', {
          failed: 1,
          total: 1,
          name: 'cli_sync',
          reason: rawError,
        }),
        ok: false,
      });
    }
  });
});
