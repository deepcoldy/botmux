// 运行时唯一汇聚点：按「单 Bot 覆盖 > 全局设置（默认 false，minSteps=3）」决定是否旁路读取并展示话题内任务进度。
// 关闭时 O(1) 返回 undefined，不触发任何 transcript / SQLite I/O。
import { supportsTaskSummary } from '../services/task-progress-activity.js';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isClaudeFamilyCliId, type CliId } from '../adapters/cli/types.js';
import type { DaemonSession } from './types.js';
import { executionDisplayTurnId, sessionExecutionSource } from './session-execution-activity.js';
import { turnStartedAt } from './turn-outcome.js';
import { lookupTurnNativeTurnId } from './turn-native-anchor.js';
import { effectiveBotDisplayName, getBot, getBotBrand } from '../bot-registry.js';
import { config } from '../config.js';
import { readGlobalConfig } from '../global-config.js';
import { knownBotAppIds } from '../services/known-bot-app-ids.js';
import {
  readSessionTaskProgress,
  resolveTaskProgressConfig,
  shouldRenderTaskProgress,
  type ResolvedTaskProgressConfig,
  type SessionTaskProgressSnapshot,
} from '../services/session-task-progress.js';

export function resolveBotTaskProgressConfig(larkAppId: string | undefined): ResolvedTaskProgressConfig {
  let botCfg: { taskProgressInCard?: boolean; taskProgressMinSteps?: number } | undefined;
  if (larkAppId) {
    try {
      botCfg = getBot(larkAppId).config;
    } catch {
      botCfg = undefined;
    }
  }
  let globalDash: { taskProgressInCard?: boolean; taskProgressMinSteps?: number } | undefined;
  try {
    globalDash = readGlobalConfig().dashboard;
  } catch {
    globalDash = undefined;
  }
  return resolveTaskProgressConfig(botCfg, globalDash);
}

export function isBotTaskProgressEnabled(larkAppId: string | undefined): boolean {
  return resolveBotTaskProgressConfig(larkAppId).enabled;
}

function lookupCrossProcessBotDisplayName(larkAppId: string, dataDir: string): string {
  try {
    return effectiveBotDisplayName(getBot(larkAppId));
  } catch {
    // 跨进程 sibling daemon：优先从共享 bots-info.json 取飞书名。
  }
  try {
    const infoPath = join(dataDir, 'bots-info.json');
    if (existsSync(infoPath)) {
      const parsed = JSON.parse(readFileSync(infoPath, 'utf-8'));
      if (Array.isArray(parsed)) {
        const hit = parsed.find((b: any) => b && b.larkAppId === larkAppId);
        if (typeof hit?.botName === 'string' && hit.botName.trim()) return hit.botName.trim();
      }
    }
  } catch {
    // ignore
  }
  return larkAppId;
}

/** A queued message can arrive while its predecessor is still writing plans.
 * Only the exact native write is the start of this attempt. Null means that
 * no plan can be attributed yet. Claude keeps its earlier boundary (known
 * execution start, else turn receipt, else session-wide) so its plans are not
 * hidden after a daemon restart. */
export function codexPlanStart(ds: DaemonSession, cliId: string | undefined,
  key?: { turnId: string; dispatchAttempt?: number }): number | null | undefined {
  if (!supportsTaskSummary(cliId)) return;
  if (isClaudeFamilyCliId(cliId)) {
    const turnId = executionDisplayTurnId(ds);
    if (!turnId) return undefined;
    if (key) {
      const source = sessionExecutionSource(ds);
      const high = ds.turnDispatchAttemptHighWater;
      const attempt = high?.turnId === turnId ? high.dispatchAttempt
        : source?.turnId === turnId ? source.dispatchAttempt : undefined;
      // Only a known newer attempt fences an older card; before any attempt is
      // observed the card's own start remains the boundary.
      if (key.turnId !== turnId || (attempt !== undefined && key.dispatchAttempt !== attempt)) return null;
    }
    return currentTurnStartedAtMs(ds);
  }
  const turnId = executionDisplayTurnId(ds);
  if (!turnId) return null;
  const source = sessionExecutionSource(ds);
  const high = ds.turnDispatchAttemptHighWater;
  const attempt = high?.turnId === turnId ? high.dispatchAttempt : source?.dispatchAttempt;
  if ((key && (key.turnId !== turnId || key.dispatchAttempt !== attempt))
    || (source && (source.turnId !== turnId || source.dispatchAttempt !== attempt))
    || ds.lastScreenStatusFromSuppressedFrame || ds.session.hiddenThinkingTurns?.includes(turnId)) return null;
  const execution = ds.replyExecutionStarts?.get(JSON.stringify([turnId, attempt ?? null]));
  return execution && execution.workerGeneration === ds.workerGeneration ? execution.startedAtMs : null;
}

/** Plan boundary for an authored card (Ask / `botmux send`), which only knows
 * its own persisted start. Claude keeps its session-wide fallback when the
 * start was not recorded; Codex/TraeX require a known attempt start. */
export function replyCardPlanStart(
  cliId: string | undefined,
  record: { startedAtMs?: number; createdAtMs: number },
  hidden: boolean | undefined,
): number | null | undefined {
  if (!supportsTaskSummary(cliId)) return;
  if (hidden && !isClaudeFamilyCliId(cliId)) return null;
  return record.startedAtMs ?? (isClaudeFamilyCliId(cliId) ? record.createdAtMs : null);
}

function currentTurnDispatchAttempt(ds: DaemonSession, turnId: string): number | undefined {
  const source = sessionExecutionSource(ds);
  const high = ds.turnDispatchAttemptHighWater;
  return high?.turnId === turnId ? high.dispatchAttempt
    : source?.turnId === turnId ? source.dispatchAttempt : undefined;
}

function currentTurnExecutionEntry(ds: DaemonSession, turnId: string) {
  const attempt = currentTurnDispatchAttempt(ds, turnId);
  return ds.replyExecutionStarts?.get(JSON.stringify([turnId, attempt ?? null]));
}

/** Exact native USER_INPUT proof for this turn/attempt, not merely an execution clock. */
export function currentTurnNativeInputObserved(ds: DaemonSession): boolean {
  const turnId = executionDisplayTurnId(ds);
  if (!turnId) return false;
  return lookupTurnNativeTurnId(ds, turnId, currentTurnDispatchAttempt(ds, turnId)) !== undefined;
}

/** Start of the turn on the live streaming card. Unified cards use their own
 * durable record instead. Undefined (not started, or observed before a daemon
 * restart) keeps the session-wide view. */
export function currentTurnStartedAtMs(ds: DaemonSession): number | undefined {
  const turnId = executionDisplayTurnId(ds);
  if (!turnId) return;
  const execution = currentTurnExecutionEntry(ds, turnId);
  const cliId = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId;
  return execution?.firstStartedAtMs ?? execution?.startedAtMs
    ?? ds.turnReceivedAtMs?.get(turnId)
    // Antigravity only has the legacy streaming card. beginNewTurn records this
    // admission/start clock even when reply timing and native execution evidence
    // are both absent, so its first card must not read a session-wide old plan.
    ?? (cliId === 'antigravity' ? turnStartedAt(ds, turnId) : undefined);
}

export function readRenderableSessionTaskProgress(opts: {
  larkAppId: string | undefined;
  sessionId: string;
  chatId?: string;
  rootMessageId?: string;
  cliId: CliId | string | undefined;
  cliSessionId?: string;
  cwd?: string;
  fresh?: boolean;
  turnReceivedAtMs?: number;
  planSinceMs?: number | null;
  turnStartedAtMs?: number;
  turnNativeInputObserved?: boolean;
  dataDir?: string;
}): SessionTaskProgressSnapshot | undefined {
  const resolved = resolveBotTaskProgressConfig(opts.larkAppId);
  if (!resolved.enabled) return undefined;
  const superAgentConfig = (() => {
    if (!opts.larkAppId) return undefined;
    try {
      return getBot(opts.larkAppId).config.superAgent;
    } catch {
      return undefined;
    }
  })();
  const dataDir = opts.dataDir ?? config.session.dataDir;
  let localAppIds: Set<string>;
  try {
    localAppIds = knownBotAppIds({ dataDir });
  } catch {
    localAppIds = new Set(opts.larkAppId ? [opts.larkAppId] : []);
  }
  if (opts.larkAppId) localAppIds.add(opts.larkAppId);

  const snapshot = readSessionTaskProgress({
    sessionId: opts.sessionId,
    cliId: opts.cliId as CliId | 'unknown' | undefined,
    cliSessionId: opts.cliSessionId,
    cwd: opts.cwd,
    larkAppId: opts.larkAppId,
    chatId: opts.chatId,
    rootMessageId: opts.rootMessageId,
    superAgentConfig,
    dataDir,
    localAppIds,
    botDisplayName: appId => lookupCrossProcessBotDisplayName(appId, dataDir),
    brand: getBotBrand(opts.larkAppId),
    fresh: opts.fresh,
    turnReceivedAtMs: opts.turnReceivedAtMs,
    planSinceMs: opts.planSinceMs,
    turnStartedAtMs: opts.turnStartedAtMs,
    turnNativeInputObserved: opts.turnNativeInputObserved,
  });
  return shouldRenderTaskProgress(snapshot, resolved.minSteps) ? snapshot : undefined;
}
