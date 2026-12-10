// Wires the pure watcher to the real host: config, fleet logs, descriptors,
// loopback IPC. Imported lazily by index-supervisor after fleet ownership.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { BugfixWatcher, type DispatchOutcome, type WatchedLog } from './watcher.js';
import { tailNewLines } from './log-tailer.js';
import {
  appendBugfixJournal,
  bugfixJournalPath,
  bugfixStatePath,
  loadBugfixState,
  saveBugfixState,
} from './state.js';
import { checkDaemonLiveness, isPidAlive, readDaemonDescriptors } from './liveness.js';
import { BUGFIX_INCIDENT_PATH, BUGFIX_LOG_TAG, BUGFIX_PING_PATH, type BugfixIncident } from './protocol.js';
import { restartAutoAllowed, RestartNotAllowedError } from './remediation-policy.js';
import type { BugfixBotGlobalConfig } from '../../global-config.js';

const DAEMON_ERR_LOG = /^daemon-(\d+)-err\.log$/;

/** Failures that heal by waiting: the target is restarting or mid-config
 *  change, busy, or the DM provider hiccupped. A missing owner or a rejected
 *  payload will not heal, so those consume attempts. */
export function isTransientDispatchFailure(status: number, error: string): boolean {
  if (status === 409) return error !== 'owner_missing';
  return status === 429 || status === 502 || status === 503;
}

/** A daemon from the notify-only generation has a strict incident schema and
 * rejects the later `remediation` field. Retry that exact incident once without
 * the optional field; its stable id still deduplicates delivery. Other 400s and
 * all other statuses return unchanged for the normal retry policy to classify. */
export async function postBugfixIncidentWithLegacyFallback(
  incident: BugfixIncident,
  post: (payload: BugfixIncident) => Promise<Response>,
): Promise<Response> {
  const response = await post(incident);
  if (response.status !== 400 || !incident.remediation) return response;
  let detail = '';
  try {
    // Clone so a non-fallback 400 remains readable by the caller's normal error
    // classification; consuming the original here would erase its reason.
    detail = String(((await response.clone().json()) as { error?: unknown }).error ?? '');
  } catch {
    return response;
  }
  if (detail !== 'invalid_incident') return response;
  const legacy: BugfixIncident = { ...incident };
  delete legacy.remediation;
  return post(legacy);
}

export interface SupervisorBugfixOptions {
  logDir: string;
  dataDir: string;
  log: (message: string) => void;
  /** Restart one bot daemon through the supervisor's serialized fleet ops.
   *  The implementation must call `assertAutoAllowed` again inside its
   *  exclusive callback, immediately before issuing the stop/start commands. */
  restartBot?: (botAppId: string, assertAutoAllowed: () => void) => Promise<void>;
}

export async function startSupervisorBugfixWatcher(opts: SupervisorBugfixOptions): Promise<BugfixWatcher> {
  const { readGlobalConfig } = await import('../../global-config.js');
  const { resolveFleetBots } = await import('../../core/fleet-runtime.js');
  const { fetchDaemonIpc } = await import('../../core/daemon-ipc-auth.js');
  const { findOnlineDaemon } = await import('../../utils/daemon-discovery.js');

  const log = (message: string) => opts.log(`${BUGFIX_LOG_TAG} ${message}`);
  let lastConfig: BugfixBotGlobalConfig | undefined;
  const readConfig = (): BugfixBotGlobalConfig | undefined => {
    try {
      lastConfig = readGlobalConfig({ fresh: true }).bugfixBot;
    } catch {
      // Keep the last good view; an unreadable config must not flap the feature.
    }
    return lastConfig;
  };

  const listLogs = (): WatchedLog[] => {
    let names: string[];
    try { names = readdirSync(opts.logDir); } catch { return []; }
    let appIdByIndex = new Map<number, string>();
    try {
      appIdByIndex = new Map(resolveFleetBots().map(bot => [bot.botIndex, bot.appId] as const));
    } catch { /* attribution is optional */ }
    const logs: WatchedLog[] = [];
    for (const name of names) {
      const match = DAEMON_ERR_LOG.exec(name);
      if (match) {
        const index = Number(match[1]);
        const appId = appIdByIndex.get(index);
        logs.push({ path: join(opts.logDir, name), source: `daemon-${index}`, ...(appId ? { botAppId: appId } : {}) });
      } else if (name === 'dashboard-err.log') {
        logs.push({ path: join(opts.logDir, name), source: 'dashboard' });
      }
    }
    return logs;
  };

  const ping = async (descriptor: { ipcPort: number }, signal?: AbortSignal): Promise<boolean> => {
    try {
      const timeout = AbortSignal.timeout(5_000);
      await fetchDaemonIpc(descriptor.ipcPort, BUGFIX_PING_PATH, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      return true; // any HTTP answer means the event loop is turning
    } catch {
      return false;
    }
  };

  const dispatch = async (target: string, incident: BugfixIncident, signal: AbortSignal): Promise<DispatchOutcome> => {
    const daemon = findOnlineDaemon(target, opts.dataDir);
    if (!daemon) {
      // Distinguish a target whose descriptor is stale (likely the very stall
      // being reported — a single notifier cannot DM about its own blocked
      // event loop) from a process that has no descriptor at all.
      const descriptor = readDaemonDescriptors(opts.dataDir).find(item => item.larkAppId === target);
      const reason = descriptor ? 'target_stalled_or_offline' : 'target_offline';
      return { ok: false, reason, transient: true };
    }
    let response: Response;
    try {
      response = await postBugfixIncidentWithLegacyFallback(incident, payload => fetchDaemonIpc(daemon.ipcPort, BUGFIX_INCIDENT_PATH, {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: { 'content-type': 'application/json' },
        // Each compatibility attempt gets its own bounded I/O timeout; the
        // watcher-wide abort still cuts off both attempts immediately.
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      }));
    } catch (error) {
      return { ok: false, reason: `transport: ${error instanceof Error ? error.message : String(error)}`, transient: true };
    }
    if (response.ok) return { ok: true };
    let detail = '';
    try { detail = String(((await response.json()) as { error?: unknown }).error ?? ''); } catch { /* ignore */ }
    return { ok: false, reason: `http_${response.status}${detail ? `:${detail}` : ''}`, transient: isTransientDispatchFailure(response.status, detail) };
  };

  const statePath = bugfixStatePath(opts.dataDir);
  const journalPath = bugfixJournalPath(opts.dataDir);
  const watcher = new BugfixWatcher({
    now: () => Date.now(),
    readConfig,
    listLogs,
    tail: (path, cursor, options) => tailNewLines(path, cursor, undefined, options),
    loadState: () => loadBugfixState(statePath),
    saveState: state => {
      try {
        saveBugfixState(statePath, state);
        return true;
      } catch (error) {
        // Return false so the watcher withholds dispatch instead of sending a
        // claim it cannot survive a restart with the same incident id.
        log(`state write failed: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    },
    journal: entry => appendBugfixJournal(journalPath, entry),
    readDescriptors: () => readDaemonDescriptors(opts.dataDir),
    checkLiveness: (descriptors, state, now, signal) => checkDaemonLiveness(descriptors, state, now, { isPidAlive, ping }, signal),
    dispatch,
    log,
    ...(opts.restartBot ? {
      remediation: {
        restartBot: async botAppId => {
          const assertAutoAllowed = () => {
            if (!restartAutoAllowed(readConfig()?.autoRemediation)) {
              throw new RestartNotAllowedError('自动重启未开启或已被关闭，未执行重启');
            }
          };
          // Fast-path check before queueing. index-supervisor invokes the same
          // assertion again inside the serialized callback so a toggle during
          // the queue wait is still honored.
          assertAutoAllowed();
          await opts.restartBot!(botAppId, assertAutoAllowed);
        },
        runCodeFix: async (incident, signal) => {
          const config = readConfig()?.autoRemediation?.codeFix;
          if (!config?.enabled || !config.repoDir || !config.agentCommand?.length) {
            return { outcome: 'failed', detail: '自动修复配置已被移除。', gates: [] };
          }
          const { runCodeFix } = await import('./code-fix/pipeline.js');
          const { spawnRunner } = await import('./code-fix/runner.js');
          return runCodeFix({
            incident,
            config,
            workRoot: join(opts.dataDir, 'bugfix-bot', 'worktrees'),
            ...(incident.source.startsWith('daemon-') ? { logHint: join(opts.logDir, `${incident.source}-err.log`) } : {}),
          }, {
            run: spawnRunner,
            log,
            stillEnabled: () => {
              const current = readConfig();
              return current?.enabled === true && current.autoRemediation?.enabled !== false && current.autoRemediation?.codeFix?.enabled === true;
            },
          }, signal);
        },
      },
    } : {}),
  });
  watcher.start();
  const config = readConfig();
  log(config?.enabled && config.targetBotAppId
    ? `watching fleet logs; target bot ${config.targetBotAppId}${config.diagnosisModel ? `, diagnosis model ${config.diagnosisModel}` : ', notify-only'}`
    : 'dormant: not configured (botmux bugfix-bot enable --bot <appId>)');
  return watcher;
}
