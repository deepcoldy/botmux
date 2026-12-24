#!/usr/bin/env node
// Fleet supervisor entry (the `__supervisor` self-re-exec target, and the Node
// `dist/index-supervisor.js` script). Replaces pm2's God daemon: it owns the
// long-lived process that spawns + monitors every bot's daemon. Boot persistence
// stays with systemd/launchd, which run `botmux start` → this supervisor.
//
// Same boot hygiene as index-daemon: scrub any session-scoped env a parent may
// have leaked, so children don't inherit a stale identity.

import { join } from 'node:path';
import { homedir } from 'node:os';
import { lstatSync, rmSync } from 'node:fs';
import { installStdioEpipeGuard } from './utils/stdio-epipe-guard.js';
import {
  scrubClaudeSessionMarkerEnv,
  scrubInvokerTerminalEnv,
  scrubSessionCliHomeEnv,
  scrubSessionTurnMarkerEnv,
  scrubWorkflowWorkerEnv,
  stripDashboardH5Env,
  stripPeerForwardEnv,
} from './utils/child-env.js';
import { scrubDetachedRestartEnvRefresh } from './core/restart-env-refresh.js';
import { resolveBotmuxDataDir } from './core/data-dir.js';
import { runSupervisorBugfixRestart } from './core/supervisor-bugfix-restart.js';
import { inspectRuntimeFiles, watchRuntimeFiles } from './core/runtime-file-health.js';
import { isStandaloneBinary } from './core/self-spawn.js';

installStdioEpipeGuard();

const configDir = join(homedir(), '.botmux');

// The supervisor deliberately does NOT wholesale-load ~/.botmux/.env: that file
// carries the Dashboard-only Feishu H5 login family, and the supervisor is not
// its consumer (the dashboard reloads it itself via index-dashboard.ts). Any
// INHERITED copy still has to go, because resolveFleetDaemonEnv() below spreads
// this process's env into every supervised member — an unstripped secret would
// sit in this long-lived process for its whole life and ride into every bot
// daemon (which then strips it again at its own boot).
//
// This also cuts the ambient-env inheritance path into the dashboard
// (supervisor is its parent; daemon is not). That's intentional: aligned
// with the long-standing scrubPm2CallerEnv convention on the pm2 path; the
// supervisor form never had this boundary before. The documented channel
// remains ~/.botmux/.env — the dashboard loads that file itself.
stripDashboardH5Env(process.env);
stripPeerForwardEnv(process.env);
// A supervisor is never a session (mirror index-daemon): a `botmux
// start/restart` issued from inside a bot session leaks that session's
// identity/capabilities into this long-lived process, and
// resolveFleetDaemonEnv() bakes whatever remains here into every daemon
// child's starting env for the supervisor's whole lifetime. Match
// index-daemon.ts's boot scrub exactly (rather than a hand-picked subset of
// keys) so this boundary can't silently fall behind the next key added there.
scrubSessionTurnMarkerEnv(process.env);
scrubSessionCliHomeEnv(process.env);
scrubClaudeSessionMarkerEnv(process.env);
scrubWorkflowWorkerEnv(process.env);
scrubInvokerTerminalEnv(process.env);
process.env.TERM = 'xterm-256color';
scrubDetachedRestartEnvRefresh(process.env);

async function main(): Promise<void> {
  const { FleetSupervisor } = await import('./core/fleet-supervisor.js');
  const {
    fleetStatePath,
    fleetDistDir,
    fleetLogDir,
    fleetCommandPath,
    fleetCommandResultsPath,
    resolveFleetBots,
    resolveFleetMembers,
    resolveFleetDaemonEnv,
    resolveWecomGroup,
    fleetDaemonNodeArgs,
  } = await import('./core/fleet-runtime.js');
  const { readFleetCommands, recordFleetCommandResult } = await import('./core/fleet-command-queue.js');
  const { logger } = await import('./utils/logger.js');
  const { FLEET_DAEMON_KILL_TIMEOUT_MS } = await import('./core/shutdown-budgets.js');

  const log = (m: string) => logger.info(`[supervisor] ${m}`);
  try {
    const { inspectDingtalkMigration, dingtalkMigrationMessages } = await import('./core/dingtalk-migration.js');
    const status = inspectDingtalkMigration();
    for (const message of dingtalkMigrationMessages(status)) {
      const line = `[supervisor] dingtalk: ${message}`;
      if (status.plugin === 'installed') logger.info(line);
      else logger.warn(line);
    }
  } catch {
    logger.warn('[supervisor] dingtalk: migration check unavailable; existing configuration was not changed');
  }
  const daemonEnv = resolveFleetDaemonEnv();

  // Every supervised member: the bot daemons from bots.json PLUS the dashboard,
  // then one member per WeCom connection whose desired state is `running` (none
  // without WeCom configuration). The dashboard is always present (mirrors the
  // old pm2 ecosystem, which always pushed a botmux-dashboard app), so the
  // supervisor stays up to run it even with zero bots configured — that's
  // exactly the state where an operator opens the dashboard to add their first
  // bot.
  const members = resolveFleetMembers({ baseEnv: daemonEnv, log });
  const botCount = resolveFleetBots().length;
  const wecomCount = members.filter((m) => m.group === 'wecom').length;

  const supervisor = new FleetSupervisor({
    statePath: fleetStatePath(),
    commandPath: fleetCommandPath(),
    distDir: fleetDistDir(),
    daemonEnv,
    cwd: configDir,
    daemonNodeArgs: fleetDaemonNodeArgs(),
    logDir: fleetLogDir(),
    killTimeoutMs: FLEET_DAEMON_KILL_TIMEOUT_MS,
    log,
    // WeCom connections can be added, started and stopped while the supervisor
    // runs: start-member / stop-member and the SIGHUP reconcile re-read them.
    resolveGroup: group => {
      const resolution = resolveWecomGroup(daemonEnv);
      for (const note of resolution.notes) log(`${group}: ${note}`);
      return resolution;
    },
    onMemberCommandResult: (result) => {
      try {
        recordFleetCommandResult(fleetCommandResultsPath(), result);
      } catch (err) {
        logger.warn(`[supervisor] could not record ${result.op} ${result.name}: ${err instanceof Error ? err.message : err}`);
      }
    },
  });

  let shuttingDown = false;
  const runtimeEntry = isStandaloneBinary() ? process.execPath : process.argv[1];
  const reportRuntimeFiles = (health: ReturnType<typeof inspectRuntimeFiles>) => {
    if (health.status === 'missing') logger.error('[supervisor] 运行入口文件缺失，受管进程可能无法启动：' + health.paths.join(', '));
    else logger.info('[supervisor] 运行入口文件已恢复');
  };
  const initialRuntimeFiles = inspectRuntimeFiles(runtimeEntry);
  if (initialRuntimeFiles.status === 'missing') reportRuntimeFiles(initialRuntimeFiles);
  const runtimeWatcher = watchRuntimeFiles({ entry: runtimeEntry, onChange: reportRuntimeFiles });
  // Started only after this process wins fleet ownership (below); stopped
  // first on shutdown so no incident is dispatched to a daemon being killed.
  let bugfixWatcher: { stop(): Promise<void> } | null = null;
  const shutdown = async (sig: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    runtimeWatcher.stop();
    logger.info(`[supervisor] ${sig} → stopping fleet`);
    await bugfixWatcher?.stop().catch(() => undefined);
    await supervisor.stopAll();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  // SIGHUP = "drain the single-bot command queue" (start-bot / stop-bot, and
  // start-member / stop-member for WeCom connections), then reconcile the WeCom
  // members with their configuration and desired state. The CLI enqueues a
  // command under the fleet lock then signals us; we own the daemon children so
  // we perform the spawn/stop. Serialized so overlapping SIGHUPs (or one
  // arriving mid-drain) can't interleave two drains.
  //
  // The queue goes first: a stop-member for a connection just set to `stopped`
  // is answered by actually stopping it, and the reconcile then removes its row.
  // Without any WeCom configuration the reconcile resolves no members and holds
  // none, so it changes nothing.
  // Fleet mutations (SIGHUP queue drains and bugfix-bot restarts) run one at
  // a time so an automatic restart can never interleave with an operator's
  // start-bot / stop-bot.
  let started = false;
  let fleetOps: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = fleetOps.then(fn, fn);
    fleetOps = run.catch(() => undefined);
    return run;
  };
  let draining = false;
  let drainAgain = false;
  const drain = async () => {
    if (shuttingDown) return;
    if (!started) { drainAgain = true; return; }
    if (draining) { drainAgain = true; return; }
    draining = true;
    try {
      do {
        drainAgain = false;
        // Peek commands without deleting them upfront: each command is
        // acknowledged by id inside supervisor.drainCommands() ONLY AFTER it
        // completes, so a SIGKILL mid-drain never drops an uncompleted stop-bot
        // intent (#5004). drainCommands itself skips a stop whose start-side
        // retirement is still in flight, across every drain.
        await exclusive(async () => {
          const commands = readFleetCommands(fleetCommandPath());
          if (commands.length > 0) {
            logger.info(`[supervisor] SIGHUP → draining ${commands.length} command(s)`);
            await supervisor.drainCommands(commands);
          }
        });
        await supervisor.reconcileGroup('wecom');
      } while (drainAgain);
    } finally {
      draining = false;
    }
  };
  process.on('SIGHUP', () => void drain());

  // Leave the caller's cgroup before forking any member (core/fleet-scope.ts):
  // a fleet started from inside a bot session must not die with its scope.
  const { moveSupervisorIntoFleetScope } = await import('./core/fleet-scope.js');
  const scope = moveSupervisorIntoFleetScope();
  if (scope.action === 'moved') logger.info(`[supervisor] moved out of ${scope.from} into ${scope.to}`);
  else if (scope.action === 'failed') logger.warn(`[supervisor] staying in ${scope.unit}: could not create an own systemd scope (${scope.reason})`);
  else if (scope.action === 'unsupported' && process.platform === 'linux') logger.info(`[supervisor] no own systemd scope: ${scope.reason}`);

  logger.info(`[supervisor] starting fleet: ${botCount} bot(s) + dashboard${process.env.BOTMUX_TOPIC_SEARCH === '0' ? '' : ' + topic-index'}${wecomCount > 0 ? ` + ${wecomCount} wecom connection(s)` : ''}`);
  if (!supervisor.start(members)) {
    // Another live supervisor already owns the fleet (two `botmux start`s
    // overlapped, e.g. the autostart watchdog and a slow first start). It keeps
    // supervising; this duplicate has spawned nothing and simply leaves.
    process.exit(0);
  }
  started = true;
  if (drainAgain || readFleetCommands(fleetCommandPath()).length > 0) {
    void drain();
  }
  // Topic search disabled: remove a real (non-symlink) index directory. This must
  // stay synchronous immediately after start() and BEFORE any await below: the
  // integration test sends SIGTERM as soon as the dashboard is online, and an
  // await here previously let the shutdown handler exit before the cleanup ran,
  // leaving the directory behind (quota-fallback-process).
  if (process.env.BOTMUX_TOPIC_SEARCH === '0') {
    const directory = join(resolveBotmuxDataDir(), 'topic-search');
    try {
      const stat = lstatSync(directory);
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        rmSync(directory, { recursive: true, force: true });
      }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) logger.warn(`[supervisor] topic-index cleanup failed: ${String(error)}`);
    }
  }
  // Backend bugfix watcher (dormant unless `bugfixBot` is enabled in global
  // config). Never allowed to take the supervisor down with it.
  if (process.env.BOTMUX_BUGFIX_BOT !== '0') {
    try {
      const { startSupervisorBugfixWatcher } = await import('./services/bugfix-bot/supervisor.js');
      const restartBot = async (appId: string, assertAutoAllowed: () => void): Promise<void> => {
        let timer: NodeJS.Timeout | undefined;
        let armTimeout!: () => void;
        const timeout = new Promise<never>((_, reject) => {
          armTimeout = () => {
            timer = setTimeout(() => reject(new Error('restart timed out after 120s')), 120_000);
          };
        });
        const run = runSupervisorBugfixRestart({
          fleetLockTarget: join(configDir, 'pm2-fleet-mutation'),
          exclusive,
          restart: async () => {
            // This stays inside the exclusive callback: an `auto off` while
            // waiting behind another fleet operation must veto the restart.
            assertAutoAllowed();
            const bot = resolveFleetBots().find(candidate => candidate.appId === appId);
            if (!bot) throw new Error(`bot ${appId} is not in the fleet`);
            const at = new Date().toISOString();
            const base = { name: bot.name, appId: bot.appId, botIndex: bot.botIndex, at };
            logger.info(`[supervisor] [bugfix-bot] restarting stalled ${bot.name}`);
            const commands = [
              { ...base, id: `bugfix-stop-${Date.now()}`, op: 'stop-bot' },
              { ...base, id: `bugfix-start-${Date.now()}`, op: 'start-bot' },
            ] as const;
            const draining = supervisor.drainCommands(commands);
            armTimeout();
            await draining;
          },
        });
        try {
          // Bound only the caller's wait after the real drain starts. `run`
          // remains in fleetOps until drainCommands actually settles, so a
          // timeout cannot let the next fleet mutation interleave with it.
          await Promise.race([run, timeout]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      const watcher = await startSupervisorBugfixWatcher({ logDir: fleetLogDir(), dataDir: resolveBotmuxDataDir(), log, restartBot });
      if (shuttingDown) await watcher.stop();
      else bugfixWatcher = watcher;
    } catch (error) {
      logger.warn(`[supervisor] [bugfix-bot] watcher not started: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // Keep the process alive supervising; children + timers hold the event loop.
}

main().catch((err) => {
  console.error(`[supervisor] fatal: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
