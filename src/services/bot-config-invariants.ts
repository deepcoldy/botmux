import { isRemoteBackendId, resolvePairedBackendId } from '../core/remote-cli-ids.js';
import { normalizeBackendType } from '../core/backend-type.js';
import { parseSandboxNetworkPolicy } from '../core/sandbox-network-policy.js';
import { validateCodexConfigHome } from './codex-config-home.js';
// 直接依赖叶子模块，勿改从 core/reply-delivery 取：reply-delivery import
// bot-registry，而 bot-registry 经 turn-reply-card → card-handler →
// bot-config-store → config-store 回到本文件，取道 reply-delivery 会闭合环，
// bun 在模块链接期报 "Export named 'resolveReplyDelivery' not found"
// （CI bun-test test/summary-command-window.test.ts 实测）。
import { scratchRefusesExplicitTranscript, zeroPromptInjectionUnsupportedReason, type ZeroPromptSandboxValue } from '../core/zero-prompt-support.js';
import { botSessionEnvValue, type EnvLayer } from '../core/session-env.js';
import { supportsTranscriptReplyDelivery } from '../services/structured-bridge-clis.js';
export type BotConfigInvariantError =
  | 'codex_config_home_conflict'
  | 'codex_browser_requires_codex_app'
  | 'codex_browser_config_conflict'
  | 'existing_app_server_sandbox_conflict'
  | 'invalid_sandbox_network_policy'
  | 'reply_delivery_unsupported'
  | 'sandbox_network_policy_requires_local_hc_oncall'
  | 'zero_prompt_unsupported';

function codexBrowserEnabled(entry: any): boolean {
  return entry?.codexBrowser === true
    || (entry?.codexBrowser && typeof entry.codexBrowser === 'object' && entry.codexBrowser.enabled === true);
}

/** Any local sandbox mode engaged (legacy boolean true or the tri-state
 *  oncall/scratch strings — a false/"off" string is not active). */
function sandboxEngaged(entry: any): boolean {
  return entry?.sandbox === true || entry?.sandbox === 'oncall' || entry?.sandbox === 'scratch';
}

const DOUBAO_TRANSPORT_ENV = 'DOUBAO_BOTMUX_TRANSPORT';

export interface BotConfigInvariantContext {
  /** Current or candidate global sessionEnv; omitted means no global layer. */
  globalSessionEnv?: EnvLayer;
  /** Required when a zero-prompt backend decision depends on the daemon default. */
  daemonBackendType?: string;
}

export interface ZeroPromptCandidateEntry {
  cliId?: string;
  backendType?: string;
  promptInjection?: string;
  sandbox?: ZeroPromptSandboxValue;
  codexRpcInput?: boolean;
  env?: Record<string, string>;
  envUnset?: string[];
}

/** Effective local transport, including global values and Bot set/unset rules. */
export function doubaoTransportForEntry(
  entry: { env?: Record<string, string>; envUnset?: string[] },
  context: BotConfigInvariantContext = {},
): 'terminal' | 'acp' {
  return botSessionEnvValue(entry, DOUBAO_TRANSPORT_ENV, context.globalSessionEnv) === 'acp' ? 'acp' : 'terminal';
}

/** Shared zero-prompt decision for a complete candidate bots.json entry. */
export function zeroPromptCandidateError(
  entry: ZeroPromptCandidateEntry,
  context: BotConfigInvariantContext = {},
): 'zero_prompt_unsupported' | undefined {
  if (entry.promptInjection !== 'none') return undefined;
  const supported = zeroPromptInjectionUnsupportedReason(entry.cliId, {
    backendType: resolvePairedBackendId(entry.cliId, entry.backendType, context.daemonBackendType),
    sandbox: entry.sandbox,
    codexRpcInput: entry.codexRpcInput === true,
    doubaoTransport: doubaoTransportForEntry(entry, context),
  }) === null;
  return supported ? undefined : 'zero_prompt_unsupported';
}

/** A global write may not move any existing Bot from a legal to an illegal combo. */
export function globalSessionEnvChangeError(
  previous: EnvLayer,
  next: EnvLayer,
  bots: readonly ZeroPromptCandidateEntry[],
  daemonBackendType: string,
): 'zero_prompt_unsupported' | undefined {
  for (const bot of bots) {
    if (bot.cliId !== 'doubao' || bot.promptInjection !== 'none') continue;
    const before = doubaoTransportForEntry(bot, { globalSessionEnv: previous });
    const after = doubaoTransportForEntry(bot, { globalSessionEnv: next });
    if (before === after) continue;
    if (zeroPromptCandidateError(bot, { globalSessionEnv: next, daemonBackendType })) return 'zero_prompt_unsupported';
  }
  return undefined;
}

/** A Dashboard change can replace both sides of the spawn pairing. Check the
 * effective pair inside the bots.json mutation, while leaving an unchanged
 * legacy pair editable. Machine-level defaults may also change after saving;
 * the worker still checks the actual backend on every launch. */
export function zeroPromptBackendChangeError(
  entry: ZeroPromptCandidateEntry,
  nextCliId: string | undefined,
  nextOverride: string | null | undefined,
  daemonDefault: string,
  context: BotConfigInvariantContext = {},
): 'zero_prompt_remote_unsupported' | 'zero_prompt_zmx_unsupported' | undefined {
  if (entry.promptInjection !== 'none') return undefined;
  const nextBackend = resolvePairedBackendId(nextCliId, nextOverride, daemonDefault);
  if (!nextBackend) return undefined;
  const currentBackend = resolvePairedBackendId(entry.cliId, entry.backendType, daemonDefault);
  if (nextCliId === entry.cliId && nextBackend === currentBackend) return undefined;
  if (isRemoteBackendId(nextBackend)) return 'zero_prompt_remote_unsupported';
  const zeroPromptReason = zeroPromptInjectionUnsupportedReason(nextCliId, {
    backendType: nextBackend,
    env: entry.env,
    doubaoTransport: doubaoTransportForEntry(entry, context),
  });
  if (zeroPromptReason === 'zmx_unsupported_for_antigravity'
    || (nextBackend === 'zmx' && zeroPromptReason === 'backend_unsupported')) {
    return 'zero_prompt_zmx_unsupported';
  }
  return undefined;
}

/** Cross-field invariants shared by every bots.json writer. */
export function botConfigInvariantError(entry: any, context: BotConfigInvariantContext = {}): BotConfigInvariantError | undefined {
  if (!entry || typeof entry !== 'object') return undefined;
  try { validateCodexConfigHome(entry); } catch { return 'codex_config_home_conflict'; }
  if (entry.sandboxNetworkPolicy !== undefined) {
    try { parseSandboxNetworkPolicy(entry.sandboxNetworkPolicy); } catch { return 'invalid_sandbox_network_policy'; }
    const backendType = normalizeBackendType(entry.backendType) ?? 'tmux';
    if ((entry.sandbox !== true && entry.sandbox !== 'oncall') || !['tmux', 'hc'].includes(backendType) || entry.existingAppServer) return 'sandbox_network_policy_requires_local_hc_oncall';
  }
  if (codexBrowserEnabled(entry)) {
    if (entry.cliId !== 'codex-app') return 'codex_browser_requires_codex_app';
    if (entry.existingAppServer || sandboxEngaged(entry) || entry.readIsolation === true) {
      return 'codex_browser_config_conflict';
    }
  }
  if (entry.existingAppServer && (sandboxEngaged(entry) || entry.readIsolation === true)) {
    return 'existing_app_server_sandbox_conflict';
  }
  // replyDelivery=transcript × scratch × 「本来支持 transcript、scratch 使其失效」
  // 的 CLI：scratch 全根 COW 把 CLI 写的转写（cursor 的 agent-transcript mirror、
  // doubao 的 agent_mode 会话树）留在 merged overlay，host 侧桥读不到，开 transcript
  // 信封会让模型不调 send 而整轮静默。放全局不变量（而非只在 replyDelivery 写入门禁）
  // 是因为这条边还能从另外两个写者进入：cliId 切换（codex+transcript+scratch 合法 →
  // 切到 cursor/doubao）与 sandbox 切换（cursor/doubao+transcript → scratch），两者都
  // 经 rmwBotEntry 落盘，在此一处判死。
  // 两个收窄条件都必须留：
  // - sandbox === 'scratch'：非 scratch 下带着显式 transcript 落盘的无采集 CLI
  //  （如从 claude-code 切 cliId 到达）运行时回落 send，不静默，master 历来放行；
  // - supportsTranscriptReplyDelivery(cliId)：opencode/codex-app/antigravity 这类
  //  「从来没有」转写采集的 CLI，即使在 scratch 下也只是回落 send，不是 scratch 让它
  //  失效。master 上 {codex,scratch,transcript} 切 cliId 到它们不拦，存量 bots.json
  //  可能有此形状；把它们也算进来会让该 bot 的任何字段编辑都被
  //  reply_delivery_unsupported 锁死（与静默无关，无收益）。
  // CLI 名单只在 core/zero-prompt-support（supportsTranscriptReplyDelivery 与 scratchRefusesExplicitTranscript）。
  // 注意：未配置的缺省值（如 doubao 缺省 transcript）不在 entry.replyDelivery 里，
  // 缺省组合由运行时回落 send 处理；机器级 BOTMUX_SANDBOX 不 materialize 进 entry，
  // 那条边由运行时回落与 worker spawnCli 的 resolved-mode 复核负责。
  // 只拦 cursor / doubao（#2828 起的口径）：grok / pi 等在 scratch 下同样采集不到，
  // 但由运行时回落 send 兜住；写盘时也拦会把存量 {grok, scratch, transcript} 条目的
  // 任何字段编辑锁死（见 scratchRefusesExplicitTranscript）。
  if (entry.replyDelivery === 'transcript'
      && entry.sandbox === 'scratch'
      && supportsTranscriptReplyDelivery(entry.cliId)
      && scratchRefusesExplicitTranscript(entry.cliId, {
        env: entry.env,
        doubaoTransport: doubaoTransportForEntry(entry, context),
      })) {
    return 'reply_delivery_unsupported';
  }
  // promptInjection=none × scratch × 「scratch 使零注入失效」的 CLI（cursor/doubao/antigravity）：
  // worker spawnCli 会拒绝启动。同上，sandbox 切换与 cliId 切换经 rmwBotEntry 落盘、不过
  // applyConfigField 的零注入门禁。只拦 scratch 致因：切回非 scratch 或关掉零注入即可修复；
  // CLI 本身不支持零注入的存量 entry 不在此锁。
  // Backend and CLI selections use zeroPromptBackendChangeError under the write
  // lock, with the daemon default that this raw-file invariant cannot know.
  if (entry.promptInjection === 'none'
      && entry.sandbox === 'scratch'
      && zeroPromptInjectionUnsupportedReason(entry.cliId, {
        sandbox: 'scratch',
        env: entry.env,
        doubaoTransport: doubaoTransportForEntry(entry, context),
      }) === 'scratch_unsupported_for_cli') {
    return 'zero_prompt_unsupported';
  }
  return undefined;
}

/**
 * Validate only entries changed by this write. An unrelated invalid legacy
 * entry must not prevent an operator from repairing or editing another bot.
 */
export function assertChangedBotConfigInvariants(
  previous: any[],
  next: any[],
  context: BotConfigInvariantContext = {},
): void {
  for (let index = 0; index < next.length; index++) {
    const entry = next[index];
    const previousEntry = entry?.larkAppId
      ? previous.find(candidate => candidate?.larkAppId === entry.larkAppId)
      : previous[index];
    if (previousEntry !== undefined && JSON.stringify(previousEntry) === JSON.stringify(entry)) continue;
    const error = botConfigInvariantError(entry, context);
    if (error) throw new Error(error);
  }
}
