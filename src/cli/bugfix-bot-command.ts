// `botmux bugfix-bot status|enable|disable` — the explicit, headless way to
// name the bot that receives backend incidents. The supervisor re-reads the
// global config on every watcher tick, so no restart is needed.
import { readBugfixJournalTail, bugfixJournalPath, bugfixStatePath, loadBugfixState } from '../services/bugfix-bot/state.js';
import type { BotConfig } from '../bot-registry.js';
import type { BugfixBotGlobalConfig } from '../global-config.js';

const USAGE = [
  'usage:',
  '  botmux bugfix-bot status [--json]',
  '  botmux bugfix-bot enable --bot <appId> [--diagnosis-bot <appId> --model <modelId>]',
  '  botmux bugfix-bot disable',
].join('\n');

export interface BugfixBotTargetCheck {
  ok: boolean;
  error?: string;
}

/** Notifier: must exist and own a Feishu transport (apiOnly bots cannot DM). */
export function validateNotifierBot(bots: readonly Pick<BotConfig, 'larkAppId' | 'apiOnly'>[], appId: string): BugfixBotTargetCheck {
  const bot = bots.find(candidate => candidate.larkAppId === appId);
  if (!bot) return { ok: false, error: 'target_unknown' };
  if (bot.apiOnly === true) return { ok: false, error: 'target_apiOnly' };
  return { ok: true };
}

/** Diagnosis bot: must be a core-only (apiOnly) bot on a CLI whose model-only
 *  path is implemented; the daemon re-checks the full capability at call time. */
export function validateDiagnosisBot(
  bots: readonly Pick<BotConfig, 'larkAppId' | 'apiOnly' | 'cliId'>[],
  appId: string,
  implemented: (cliId: string) => boolean,
): BugfixBotTargetCheck {
  const bot = bots.find(candidate => candidate.larkAppId === appId);
  if (!bot) return { ok: false, error: 'diagnosis_bot_unknown' };
  if (bot.apiOnly !== true) return { ok: false, error: 'diagnosis_bot_not_core_only' };
  if (!implemented(String(bot.cliId))) return { ok: false, error: 'diagnosis_bot_runtime_unsupported' };
  return { ok: true };
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return value.trim();
}

export async function cmdBugfixBot(args: string[]): Promise<number> {
  const sub = args[0];
  try {
    if (sub === 'status') return await status(args.includes('--json'));
    if (sub === 'enable') return await enable(args.slice(1));
    if (sub === 'disable') return await disable();
    process.stderr.write(`${USAGE}\n`);
    return 2;
  } catch (error) {
    process.stderr.write(`bugfix-bot: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

async function enable(args: string[]): Promise<number> {
  const bot = flag(args, '--bot');
  const diagnosisBot = flag(args, '--diagnosis-bot');
  const model = flag(args, '--model');
  if (!bot) throw new Error(`--bot is required\n${USAGE}`);
  if (Boolean(diagnosisBot) !== Boolean(model)) throw new Error('--diagnosis-bot and --model must be given together');
  const { loadBotConfigs } = await import('../bot-registry.js');
  const bots = loadBotConfigs();
  const notifier = validateNotifierBot(bots, bot);
  if (!notifier.ok) throw new Error(`${notifier.error}: ${bot}`);
  if (diagnosisBot) {
    const { modelOnlyAssessments } = await import('../services/constrained-invocation/support-status.js');
    const implemented = (cliId: string) => (modelOnlyAssessments as Record<string, { status: string }>)[cliId]?.status === 'implemented';
    const check = validateDiagnosisBot(bots, diagnosisBot, implemented);
    if (!check.ok) throw new Error(`${check.error}: ${diagnosisBot}`);
  }
  const { writeBugfixBotConfig } = await import('../global-config.js');
  const next: BugfixBotGlobalConfig = {
    enabled: true,
    targetBotAppId: bot,
    ...(diagnosisBot && model ? { diagnosisBotAppId: diagnosisBot, diagnosisModel: model } : {}),
  };
  const saved = writeBugfixBotConfig(next);
  process.stdout.write(`bugfix-bot enabled: notifier ${saved.targetBotAppId}${saved.diagnosisBotAppId ? `, diagnosis ${saved.diagnosisBotAppId} (${saved.diagnosisModel})` : ', notify-only'}\n`);
  process.stdout.write('The supervisor picks this up within one watcher tick; incidents are DMed to the notifier bot\'s owner.\n');
  return 0;
}

async function disable(): Promise<number> {
  const { readGlobalConfig, writeBugfixBotConfig } = await import('../global-config.js');
  const current = readGlobalConfig({ fresh: true }).bugfixBot ?? {};
  writeBugfixBotConfig({ ...current, enabled: false });
  process.stdout.write('bugfix-bot disabled; the watcher goes dormant and forgets its read positions.\n');
  return 0;
}

async function status(json: boolean): Promise<number> {
  const { readGlobalConfig } = await import('../global-config.js');
  const { resolveBotmuxDataDir } = await import('../core/data-dir.js');
  const { findOnlineDaemon } = await import('../utils/daemon-discovery.js');
  const dataDir = resolveBotmuxDataDir();
  const config = readGlobalConfig({ fresh: true }).bugfixBot ?? {};
  const state = loadBugfixState(bugfixStatePath(dataDir));
  const records = Object.values(state.signatures);
  const pending = records.filter(record => record.pendingIncidentId);
  const recent = readBugfixJournalTail(bugfixJournalPath(dataDir), 10);
  const targetAppId = config.targetBotAppId;
  const targetOnline = targetAppId ? findOnlineDaemon(targetAppId, dataDir) !== null : undefined;
  const summary = {
    configured: config.enabled === true && !!config.targetBotAppId,
    config,
    targetOnline,
    watchedFiles: Object.keys(state.cursors).length,
    trackedSignatures: records.length,
    pending: pending.map(record => ({ category: record.category, source: record.source, count: record.windowCount, attempts: record.dispatchAttempts ?? 0 })),
    stallSuspects: Object.keys(state.stallSuspects),
    recent,
  };
  if (json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  }
  const lines = [
    summary.configured
      ? `bugfix-bot: enabled → notifier ${config.targetBotAppId}${config.diagnosisBotAppId ? `, diagnosis ${config.diagnosisBotAppId} (${config.diagnosisModel})` : ' (notify-only)'}`
      : 'bugfix-bot: not configured — run `botmux bugfix-bot enable --bot <appId>` to name the bot that receives backend incidents',
    `watched logs: ${summary.watchedFiles}, tracked signatures: ${summary.trackedSignatures}, pending: ${pending.length}`,
    ...(summary.stallSuspects.length ? [`stall suspects: ${summary.stallSuspects.join(', ')}`] : []),
    ...(summary.configured && targetOnline === false
      ? ['⚠️  通知 Bot 当前心跳陈旧或不在线：若它正是被探测到卡死的 Bot，本机会无法经它投递自身卡死告警；请配置第二个健康 Bot 作为 fallback（见设计文档“限制”）。']
      : []),
    ...(recent.length ? ['recent:', ...recent.map(entry => `  ${entry.at} ${entry.event} ${entry.category ?? ''} ${entry.source ?? ''}${entry.detail ? ` — ${entry.detail}` : ''}`)] : []),
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}
