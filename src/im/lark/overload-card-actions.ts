/**
 * Every button on the overload alert card: end a process, refresh, clean zombie
 * sessions, suspend idle ones, restart a browser.
 *
 * Ending a process passes five gates, in this order:
 *  1. the clicker is the bot owner;
 *  2. the alert is still enabled for this bot, the (pid, startToken) pair is on this
 *     card, unlocked, and its one-shot claim on the card's nonce is still free;
 *  3. the live process still has that start token and name and is not protected
 *     (`endOverloadProcess` re-reads all of it right before the signal);
 *  4. SIGTERM only, and the card reports what really happened to the process;
 *  5. every attempt past gate 1 is logged with who, what and the outcome.
 *
 * Slow work can outlive the 2.5s ACK window, after which the dispatcher drops a
 * toast-only result, so outcomes are saved on the card state and returned as a card.
 */
import { getOwnerOpenId } from '../../bot-registry.js';
import { resolveBrowserTargets, restartBrowser } from '../../core/browser-restart.js';
import {
  buildOverloadAlertCard,
  buildOverloadExpiredCard,
  isOverloadAlertTarget,
  OVERLOAD_ACTION_CLEAN_STOPPED,
  OVERLOAD_ACTION_KILL_PROCESS,
  OVERLOAD_ACTION_NOOP,
  OVERLOAD_ACTION_REFRESH,
  OVERLOAD_ACTION_RESTART_BROWSER,
  OVERLOAD_ACTION_SUSPEND_IDLE,
  overloadProcessKey,
  withOverloadCounts,
  withOverloadRefresh,
  withOverloadResult,
  type OverloadCardResult,
  type OverloadCardState,
  type OverloadSessionCounts,
} from '../../core/host-overload-alert.js';
import {
  captureOverloadRefresh,
  endOverloadProcess,
  type EndProcessResult,
} from '../../core/overload-processes.js';
import { readGlobalConfig } from '../../global-config.js';
import { logger } from '../../utils/logger.js';
import { withOverloadCardWork } from './overload-card-sync.js';
import {
  claimOverloadNonce,
  isOverloadNonceLive,
  latestOverloadCardState,
  releaseOverloadNonce,
  saveOverloadCardState,
} from './overload-nonce.js';

export type OverloadSweepMode = 'clean_stopped' | 'suspend_idle';

export interface OverloadCardActionDeps {
  countSessions(): Promise<OverloadSessionCounts>;
  /** Throws unless every responsive daemon acked; `skipped` daemons were not asked. */
  sweepSessions(mode: OverloadSweepMode): Promise<{ affected: number; skipped: number }>;
  endProcess?: typeof endOverloadProcess;
  capture?: typeof captureOverloadRefresh;
}

interface Click {
  value: Record<string, unknown>;
  larkAppId: string;
  operatorOpenId?: string;
  messageId?: string;
}

const ACTIONS = new Set<unknown>([
  OVERLOAD_ACTION_CLEAN_STOPPED, OVERLOAD_ACTION_SUSPEND_IDLE, OVERLOAD_ACTION_RESTART_BROWSER,
  OVERLOAD_ACTION_KILL_PROCESS, OVERLOAD_ACTION_REFRESH, OVERLOAD_ACTION_NOOP,
]);
export const isOverloadCardAction = (action: unknown): boolean => ACTIONS.has(action);

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const toast = (type: 'info' | 'warning' | 'error', content: string) => ({ toast: { type, content } });
const render = (st: OverloadCardState): unknown => JSON.parse(buildOverloadAlertCard(st));
const expired = (detail?: string): unknown => JSON.parse(buildOverloadExpiredCard(detail));
/** The card stays usable, so a repeated click must not replace it. */
const alreadyClicked = () => toast('info', '这个按钮已点过，结果会更新在卡片上');

/** Change the newest state of this card, never an older copy of it. `held` is only
 *  used once the card expired mid-work, so a slow click can still answer. */
function commit(held: OverloadCardState, change: (st: OverloadCardState) => OverloadCardState): OverloadCardState {
  const next = change(latestOverloadCardState(held.nonce) ?? held);
  saveOverloadCardState(next);
  return next;
}

/** The card behind the click; undefined when it expired (TTL or daemon restart). */
function parseCardState(raw: unknown): OverloadCardState | undefined {
  try {
    const st = JSON.parse(typeof raw === 'string' ? raw : '') as OverloadCardState;
    return typeof st?.nonce === 'string' && isOverloadNonceLive(st.nonce) ? latestOverloadCardState(st.nonce) ?? st : undefined;
  } catch { return undefined; }
}

export async function handleOverloadCardAction(click: Click, deps: OverloadCardActionDeps): Promise<unknown> {
  const { value, larkAppId, operatorOpenId, messageId } = click;
  // Some clients still report clicks on a disabled button.
  if (value.action === OVERLOAD_ACTION_NOOP) return toast('info', '该操作已执行过');
  if (!operatorOpenId || operatorOpenId !== getOwnerOpenId(larkAppId)) {
    logger.info(`[overload] ${String(value.action)} blocked for non-owner: ${operatorOpenId}`);
    return toast('error', '仅 owner 可操作');
  }
  const st = parseCardState(value.st);
  if (!st) return expired();
  const work = <T>(run: () => Promise<T>) => withOverloadCardWork({ nonce: st.nonce, larkAppId, messageId }, run);
  switch (value.action) {
    case OVERLOAD_ACTION_KILL_PROCESS: return endProcess(st, click, deps, work);
    case OVERLOAD_ACTION_REFRESH: return refresh(st, deps, work);
    case OVERLOAD_ACTION_RESTART_BROWSER: return restartBrowserFromCard(st, click, work);
    default: return sweep(st, click, deps, work);
  }
}

type Work = <T>(run: () => Promise<T>) => Promise<T>;

// ─── End a process ──────────────────────────────────────────────────────────

function describe(result: EndProcessResult): Pick<OverloadCardResult, 'status' | 'detail' | 'gone'> {
  switch (result.status) {
    case 'ended': return { status: 'ok', gone: true, detail: '已退出（SIGTERM）。' };
    case 'already_exited': return { status: 'ok', gone: true, detail: '点击前就已经退出，没有发送信号。' };
    case 'reused': return { status: 'failed', gone: true, detail: '原进程已退出，这个 PID 现在属于另一个进程，未执行。' };
    case 'changed': return { status: 'failed', detail: `这个进程现在运行的是 ${result.name}，和卡片上的不一致，未执行。请刷新后再确认。` };
    case 'refused': return { status: 'failed', detail: `${result.lock}，未执行。` };
    case 'failed': return { status: 'failed', detail: `结束失败：${result.error}。` };
    case 'still_running': return {
      status: 'failed',
      detail: result.state === 'D'
        ? '已发送 SIGTERM，但进程卡在等 IO/内存（D 态），要等这次等待结束才会退出。可稍后刷新查看。'
        : '已发送 SIGTERM，但进程还没有退出。可稍后刷新查看，仍在列表里时可以再点一次。',
    };
  }
}

/** Like the browser targets, a card stays clickable after the feature was turned off. */
function alertEnabled(larkAppId: string): boolean {
  try { return isOverloadAlertTarget(readGlobalConfig().hostOverloadAlert, larkAppId); } catch { return false; }
}

async function endProcess(
  st: OverloadCardState,
  { value, larkAppId, operatorOpenId }: Click,
  deps: OverloadCardActionDeps,
  work: Work,
): Promise<unknown> {
  const target = st.topProcs?.find(p => p.pid === value.pid && p.startToken === value.startToken);
  const audit = (outcome: string) => logger.info(
    `[overload] end process by owner ${operatorOpenId}: pid=${String(value.pid)} comm=${target?.name ?? '?'} `
    + `owner=${target?.owner ?? '-'} result=${outcome}`,
  );
  if (!alertEnabled(larkAppId)) {
    audit('refused:alert-disabled');
    return toast('warning', '过载告警已关闭或改由其他 Bot 通知，这张卡不再执行操作');
  }
  const key = target && overloadProcessKey(target);
  const claimKey = `${OVERLOAD_ACTION_KILL_PROCESS}:${key}`;
  if (!target || !key) {
    audit('refused:not-on-card');
    return toast('warning', '这个进程已不在当前告警卡上，请刷新后再试');
  }
  if (target.lock) {
    audit(`refused:${target.lock}`);
    return toast('error', `${target.lock}，不能从卡片结束`);
  }
  if (!claimOverloadNonce(st.nonce, claimKey)) {
    audit('refused:already-clicked');
    return alreadyClicked();
  }

  return work(async () => {
    const label = `${target.name} (PID ${target.pid})`;
    commit(st, latest => withOverloadResult(latest, { key, status: 'pending', target: label, detail: '正在结束…' }));
    // Logged before the signal too: the daemon may die while waiting for the exit.
    audit('requested');
    let result: EndProcessResult;
    try {
      result = await (deps.endProcess ?? endOverloadProcess)({ pid: target.pid, startToken: target.startToken, name: target.name });
    } catch (err) {
      result = { status: 'failed', error: '执行出错' };
      logger.warn(`[overload] end process pid=${target.pid} threw: ${errorText(err)}`);
    }
    audit(`${result.status}${'lock' in result ? `:${result.lock}` : 'error' in result ? `:${result.error}` : ''}`);
    const outcome = describe(result);
    // The process is still there, so the owner may try again; every retry goes
    // through all the gates from the start.
    if (!outcome.gone) releaseOverloadNonce(st.nonce, claimKey);
    let shown = commit(st, latest => withOverloadResult(latest, { key, target: label, ...outcome }));

    try {
      const fresh = await (deps.capture ?? captureOverloadRefresh)(st.reasons);
      shown = commit(shown, latest => withOverloadRefresh(latest, fresh));
    } catch (err) {
      logger.warn(`[overload] refresh after ending a process failed: ${errorText(err)}`);
    }
    return render(latestOverloadCardState(st.nonce) ?? shown);
  });
}

// ─── Refresh ────────────────────────────────────────────────────────────────

async function refresh(st: OverloadCardState, deps: OverloadCardActionDeps, work: Work): Promise<unknown> {
  // The claim only keeps two refreshes from overlapping; it is always given back.
  if (!claimOverloadNonce(st.nonce, OVERLOAD_ACTION_REFRESH)) return toast('info', '正在刷新，请稍候');
  return work(async () => {
    try {
      const [fresh, counts] = await Promise.all([
        (deps.capture ?? captureOverloadRefresh)(st.reasons),
        deps.countSessions().catch((err) => {
          logger.warn(`[overload] refresh count failed: ${errorText(err)}`);
          return undefined;
        }),
      ]);
      return render(commit(st, (latest) => {
        const next = withOverloadRefresh(latest, fresh);
        return counts ? withOverloadCounts(next, counts) : next;
      }));
    } catch (err) {
      logger.warn(`[overload] refresh failed: ${errorText(err)}`);
      return toast('error', '刷新失败，请稍后重试');
    } finally {
      releaseOverloadNonce(st.nonce, OVERLOAD_ACTION_REFRESH);
    }
  });
}

// ─── Clean / suspend sessions ───────────────────────────────────────────────

async function sweep(
  st: OverloadCardState,
  { value, operatorOpenId }: Click,
  deps: OverloadCardActionDeps,
  work: Work,
): Promise<unknown> {
  const action = value.action as string;
  const mode: OverloadSweepMode = action === OVERLOAD_ACTION_CLEAN_STOPPED ? 'clean_stopped' : 'suspend_idle';
  // One-shot per (nonce, action): the OTHER button on the same card stays
  // clickable (different action), but this button can't re-fire.
  if (!claimOverloadNonce(st.nonce, action)) return alreadyClicked();
  return work(async () => {
    let swept: { affected: number; skipped: number };
    try {
      swept = await deps.sweepSessions(mode);
    } catch (err) {
      logger.warn(`[overload] ${action} failed: ${errorText(err)}`);
      // Only the destructive sweep is guarded here: roll back the claim so a
      // transient sweep failure doesn't permanently burn the button — the owner
      // can click it again to retry. (The post-sweep count refresh below is
      // deliberately outside this try: once the sweep has run, its failure must
      // not re-open the button for a second destructive run.)
      releaseOverloadNonce(st.nonce, action);
      return toast('error', '执行失败，请稍后重试或用 CLI 手动处理');
    }
    const { affected, skipped } = swept;
    let shown: OverloadCardState;
    if (skipped > 0) {
      // Bots that are stuck were never asked, so this sweep is not done.
      releaseOverloadNonce(st.nonce, action);
      shown = commit(st, latest => withOverloadResult(latest, {
        key: action,
        status: 'failed',
        target: mode === 'clean_stopped' ? '清僵尸会话' : '挂起闲置会话',
        detail: `已处理 ${affected} 个；另有 ${skipped} 个 Bot 没有响应，未执行，可稍后再点一次。`,
      }));
    } else {
      shown = commit(st, latest => ({
        ...latest,
        ...(mode === 'clean_stopped' ? { cleanedN: affected } : { suspendedN: affected }),
        results: latest.results?.filter(r => r.key !== action),
      }));
    }
    // Refresh the machine-wide candidate counts so the still-live button and the
    // header reflect what's left. Best-effort: the sweep already succeeded, so a
    // count failure must not roll back the nonce.
    try {
      const counts = await deps.countSessions();
      shown = commit(shown, latest => withOverloadCounts(latest, counts));
    } catch (err) {
      logger.warn(`[overload] post-sweep count refresh failed: ${errorText(err)}`);
    }
    logger.info(`[overload] ${action} by owner ${operatorOpenId}: affected=${affected} skippedDaemons=${skipped}, remaining stopped=${shown.stopped} idle=${shown.idle}`);
    // Rebuild the SAME card: clicked button → ✓done+disabled, other → still live.
    return render(shown);
  });
}

// ─── Restart a browser ──────────────────────────────────────────────────────

/** Runs in this daemon: the browser lives on this host. */
async function restartBrowserFromCard(st: OverloadCardState, { value, operatorOpenId }: Click, work: Work): Promise<unknown> {
  const bundleId = typeof value.bundleId === 'string' ? value.bundleId : '';
  if (!bundleId) return toast('error', '按钮缺少 bundleId');
  // Fail-closed against config drift: the button lives
  // on a card that stays clickable for the nonce's 1h TTL, but the config's
  // enabled targets can change underneath it (a target disabled via
  // `enabled:false` or removed entirely). Before we quit a real host browser,
  // require the bundleId to be present BOTH on this card's `st.browsers` (it
  // was a rendered button, not a forged value) AND in the live resolved
  // enabled targets (it's still an allowed target right now). Either miss →
  // refuse without touching the browser, so a stale card can't kill a browser
  // the operator has since taken off the allow-list.
  const target = (st.browsers ?? []).find(b => b.bundleId === bundleId);
  let liveTargets: ReturnType<typeof resolveBrowserTargets> = [];
  try {
    const alertCfg = (readGlobalConfig().hostOverloadAlert ?? {}) as { browserRestartTargets?: unknown };
    liveTargets = resolveBrowserTargets(alertCfg.browserRestartTargets);
  } catch { /* resolver is pure over config; treat a throw as "no live targets" → fail-closed below */ }
  const liveTarget = liveTargets.find(t => t.bundleId === bundleId);
  if (!target || !liveTarget) {
    logger.info(`[overload] restart browser refused (config drift): bundleId=${bundleId} onCard=${!!target} liveEnabled=${!!liveTarget}`);
    return expired('该浏览器的重启配置已变更或卡片已过期，未执行。');
  }
  const label = target.label ?? liveTarget.label ?? bundleId;
  // One-shot per (nonce, bundleId): each browser button burns its own claim so
  // the owner can bounce several browsers on one card, but none twice.
  const claimKey = `${OVERLOAD_ACTION_RESTART_BROWSER}:${bundleId}`;
  if (!claimOverloadNonce(st.nonce, claimKey)) return alreadyClicked();
  return work(async () => {
    const openArgs = liveTarget.openArgs;
    let failure: string | undefined;
    try {
      const result = await restartBrowser({ bundleId, ...(openArgs ? { openArgs } : {}) });
      // Not ok: quit never happened (e.g. unsaved-changes dialog), nothing was
      // killed. Not relaunched: the browser is now DOWN, so never mark it restarted.
      if (!result.ok) failure = result.error ?? '重启失败';
      else if (!result.relaunched) failure = `已退出但重开失败：${result.error ?? '未知错误'}。可再点一次重试重开`;
    } catch (err) {
      failure = '重启失败，请稍后重试';
      logger.warn(`[overload] restart browser ${label} threw: ${errorText(err)}`);
    }
    if (failure !== undefined) {
      logger.warn(`[overload] restart browser ${label} failed: ${failure}`);
      releaseOverloadNonce(st.nonce, claimKey);
      const detail = failure;
      return render(commit(st, latest => withOverloadResult(latest, { key: claimKey, status: 'failed', target: label, detail })));
    }
    logger.info(`[overload] browser ${label} restarted by owner ${operatorOpenId}`);
    return render(commit(st, latest => ({
      ...latest,
      restartedBrowsers: [...new Set([...(latest.restartedBrowsers ?? []), bundleId])],
      results: latest.results?.filter(r => r.key !== claimKey),
    })));
  });
}
