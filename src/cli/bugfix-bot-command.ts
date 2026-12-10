// `botmux bugfix-bot status|enable|disable` — the explicit, headless way to
// name the bot that receives backend incidents. The supervisor re-reads the
// global config on every watcher tick, so no restart is needed.
import { readBugfixJournalTail, bugfixJournalPath, bugfixStatePath, loadBugfixState } from '../services/bugfix-bot/state.js';
import type { BotConfig } from '../bot-registry.js';
import type { BugfixBotGlobalConfig } from '../global-config.js';
import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const USAGE = [
  'usage:',
  '  botmux bugfix-bot status [--json]',
  '  botmux bugfix-bot enable --bot <appId> [--diagnosis-bot <appId> --model <modelId>]',
  '  botmux bugfix-bot disable',
  '  botmux bugfix-bot auto on|off                      # all automatic remediation',
  '  botmux bugfix-bot autofix enable --repo <dir> --agent-json \'["claude",...]\'',
  '      --confined-runner-json \'["/abs/runner",...]\'  # wraps Agent and every gate',
  '      [--submit-json \'["cmd",...]\'] [--no-submit] [--base origin/master] [--max-per-day 2]',
  '  botmux bugfix-bot autofix disable',
].join('\n');

/** Agent presets are deliberately not built in: direct claude/codex processes
 * inherit host credentials and do not provide the required whole-process
 * filesystem/network boundary. --confined-runner-json names a trusted external
 * runner which wraps both the Agent and all gate commands, enforces isolation,
 * and provisions model auth only for the agent role. */

function jsonArgv(value: string | undefined, name: string): string[] | undefined {
  if (value === undefined) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw new Error(`${name} must be a JSON array of strings`); }
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every(item => typeof item === 'string' && item)) {
    throw new Error(`${name} must be a non-empty JSON array of strings`);
  }
  return parsed as string[];
}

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
    if (sub === 'auto') return await auto(args[1]);
    if (sub === 'autofix') return await autofix(args.slice(1));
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
  const { readGlobalConfig, writeBugfixBotConfig } = await import('../global-config.js');
  const current = readGlobalConfig({ fresh: true }).bugfixBot ?? {};
  const next: BugfixBotGlobalConfig = {
    enabled: true,
    targetBotAppId: bot,
    ...(diagnosisBot && model ? { diagnosisBotAppId: diagnosisBot, diagnosisModel: model } : {}),
    ...(current.autoRemediation ? { autoRemediation: current.autoRemediation } : {}),
  };
  const saved = writeBugfixBotConfig(next);
  const restartOn = current.autoRemediation?.enabled === true
    && current.autoRemediation?.restartStalledDaemon !== false;
  process.stdout.write(`bugfix-bot enabled: notifier ${saved.targetBotAppId}${saved.diagnosisBotAppId ? `, diagnosis ${saved.diagnosisBotAppId} (${saved.diagnosisModel})` : ', notify-only'}\n`);
  process.stdout.write('The supervisor picks this up within one watcher tick; incidents are DMed to the notifier bot\'s owner.\n');
  process.stdout.write(restartOn
    ? 'Automatic restart of stalled daemons is on; run `botmux bugfix-bot auto off` to stop it.\n'
    : 'Automatic restart of stalled daemons is off by default; run `botmux bugfix-bot auto on` to enable it.\n');
  return 0;
}

async function disable(): Promise<number> {
  const { readGlobalConfig, writeBugfixBotConfig } = await import('../global-config.js');
  const current = readGlobalConfig({ fresh: true }).bugfixBot ?? {};
  writeBugfixBotConfig({ ...current, enabled: false });
  process.stdout.write('bugfix-bot disabled; the watcher goes dormant and forgets its read positions.\n');
  return 0;
}

async function auto(value: string | undefined): Promise<number> {
  if (value !== 'on' && value !== 'off') throw new Error(`usage: botmux bugfix-bot auto on|off`);
  const { readGlobalConfig, writeBugfixBotConfig } = await import('../global-config.js');
  const current = readGlobalConfig({ fresh: true }).bugfixBot ?? {};
  writeBugfixBotConfig({ ...current, autoRemediation: { ...current.autoRemediation, enabled: value === 'on' } });
  process.stdout.write(value === 'on'
    ? 'automatic remediation on: stalled daemons are restarted; code fixes run when autofix is configured.\n'
    : 'automatic remediation off: every incident is reported for a human.\n');
  return 0;
}

async function autofix(args: string[]): Promise<number> {
  const { readGlobalConfig, writeBugfixBotConfig } = await import('../global-config.js');
  const current = readGlobalConfig({ fresh: true }).bugfixBot ?? {};
  if (args[0] === 'disable') {
    const codeFix = { ...current.autoRemediation?.codeFix, enabled: false };
    writeBugfixBotConfig({ ...current, autoRemediation: { ...current.autoRemediation, codeFix } });
    process.stdout.write('code auto-fix disabled; code-level incidents are reported for a human.\n');
    return 0;
  }
  if (args[0] !== 'enable') throw new Error(USAGE);
  const repo = flag(args, '--repo');
  if (!repo || !isAbsolute(repo) || !existsSync(join(repo, '.git'))) throw new Error('--repo must be the absolute path of a BotMux git checkout');
  if (!existsSync(join(repo, 'node_modules'))) throw new Error(`${repo} has no node_modules: install dependencies there first`);
  if (flag(args, '--agent') !== undefined) {
    throw new Error('bare --agent presets are unsupported; use --agent-json together with --confined-runner-json');
  }
  const agentCommand = jsonArgv(flag(args, '--agent-json'), '--agent-json');
  const confinedRunnerCommand = jsonArgv(flag(args, '--confined-runner-json'), '--confined-runner-json');
  if (!agentCommand || !confinedRunnerCommand) {
    throw new Error('--agent-json and --confined-runner-json are both required; the runner wraps Agent and every gate with OS isolation');
  }
  const submitCommand = jsonArgv(flag(args, '--submit-json'), '--submit-json');
  const noSubmit = args.includes('--no-submit');
  if (noSubmit && submitCommand) throw new Error('--no-submit cannot be used with --submit-json');
  const maxPerDayRaw = flag(args, '--max-per-day');
  const maxPerDay = maxPerDayRaw === undefined ? undefined : Number(maxPerDayRaw);
  if (maxPerDay !== undefined && !(Number.isInteger(maxPerDay) && maxPerDay >= 0 && maxPerDay <= 20)) throw new Error('--max-per-day must be 0..20');
  const baseRef = flag(args, '--base');
  const codeFix = {
    ...current.autoRemediation?.codeFix,
    enabled: true,
    repoDir: repo,
    agentCommand,
    agentIsolation: 'external' as const,
    confinedRunnerCommand,
    ...(submitCommand ? { submitCommand } : {}),
    ...(baseRef ? { baseRef } : {}),
    ...(maxPerDay !== undefined ? { maxPerDay } : {}),
  };
  if (noSubmit) delete codeFix.submitCommand;
  const saved = writeBugfixBotConfig({ ...current, autoRemediation: { ...current.autoRemediation, codeFix } });
  // Omission preserves an existing submit command; --no-submit explicitly
  // clears it. Report the effective saved mode, not just this invocation's argv.
  const submits = !!saved.autoRemediation?.codeFix?.submitCommand?.length;
  process.stdout.write(`code auto-fix enabled in ${repo} with ${agentCommand[0]}; ${submits ? 'passing fixes are submitted as PRs' : 'passing fixes stay on a local branch (--no-submit or no submit command)'}.\n`);
  if (current.autoRemediation?.enabled === false) {
    process.stdout.write('note: the global auto-remediation switch is off (`botmux bugfix-bot auto off`); code fixes stay blocked until you run `botmux bugfix-bot auto on`.\n');
  }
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
    remediation: {
      // Effective autonomous-restart posture: default off until `auto on`.
      auto: config.autoRemediation?.enabled === true,
      restartStalledDaemon: config.autoRemediation?.enabled === true
        && config.autoRemediation?.restartStalledDaemon !== false,
      codeFix: config.autoRemediation?.codeFix?.enabled === true && config.autoRemediation.codeFix.agentIsolation === 'external' && !!config.autoRemediation.codeFix.confinedRunnerCommand?.length ? { repoDir: config.autoRemediation.codeFix.repoDir, agent: config.autoRemediation.codeFix.agentCommand?.[0], submits: !!config.autoRemediation.codeFix.submitCommand } : null,
      tasks: Object.values(state.remediation.tasks).map(task => ({ action: task.action, status: task.status, outcome: task.result?.outcome ?? null, url: task.result?.url ?? null })),
    },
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
    `automatic restart of stalled daemons: ${summary.remediation.restartStalledDaemon ? 'on' : 'off (default; run `botmux bugfix-bot auto on`)'}; code auto-fix: ${summary.remediation.codeFix ? `${summary.remediation.codeFix.agent} in ${summary.remediation.codeFix.repoDir}${summary.remediation.codeFix.submits ? ' → PR' : ' (local branch only)'}` : 'off'}`,
    ...summary.remediation.tasks.map(task => `  ${task.action} ${task.status}${task.outcome ? ` → ${task.outcome}` : ''}${task.url ? ` ${task.url}` : ''}`),
    ...(recent.length ? ['recent:', ...recent.map(entry => `  ${entry.at} ${entry.event} ${entry.category ?? ''} ${entry.source ?? ''}${entry.detail ? ` — ${entry.detail}` : ''}`)] : []),
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}
