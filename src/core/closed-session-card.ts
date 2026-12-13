import { getBot } from '../bot-registry.js';
import { config } from '../config.js';
import { atomcodeLocalResumeHomeForSession } from '../services/atomcode-launch-home.js';
import { qoderLocalResumeConfigDirForSession } from '../services/qoder-launch-home.js';
import { createCliAdapterSync } from '../adapters/cli/registry.js';
import { withResumeCommandEnv } from '../adapters/cli/resume-command-env.js';
import { resolveCliRuntime, runtimePathOverride } from '../adapters/cli/runtime.js';
import { decorateResumeForWrapper, ttadkAcceptsModel } from '../setup/cli-selection.js';
import { decorateResumeForCliLaunchMode } from './cli-launch-mode.js';
import { resolveSessionCliConfigDir } from './cli-config-dir.js';
import { buildSessionClosedCard } from '../im/lark/card-builder.js';
import type { Session } from '../types.js';
import { sessionAnchorId, storedSessionAnchorId, type DaemonSession } from './types.js';
import { resumeStartsFresh } from '../services/resume-fresh-policy.js';
import { remoteContextRetentionSeconds } from './remote-runner-reopen.js';
import { resolveSessionLaunchModel } from './session-model.js';
import { cachedTtadkDefaultModelFlag, probeTtadkDefaultModelFlag } from '../services/ttadk-model-catalog.js';
import { botInjectedEnv, buildSessionChildEnv } from './env-policy.js';
import type { Locale } from '../i18n/index.js';
import { sessionWorktreeOffer } from './session-worktree-cleanup.js';
import { closedCardWorktreeSection, type ClosedCardCleanupState } from '../im/lark/session-worktree-cleanup-card.js';

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function replaceResumeExecutable(command: string, executable: string): string {
  const rest = command.trim().replace(/^\S+/, '').trimStart();
  return rest ? `${shellQuote(executable)} ${rest}` : shellQuote(executable);
}

/**
 * Build the same "session closed" card `/close` emits for a session that is
 * about to be displaced (e.g. a mid-session `/repo` switch reuses the SAME
 * anchor for a fresh session). Without this trace the old context vanishes —
 * relay/adopt/resume all hit `anchor_occupied` once the new session holds the
 * anchor — so the card keeps it visible and carries the terminal
 * `claude --resume` command as the real recovery path.
 *
 * A live DaemonSession should still be captured before displacement so its
 * runtime-only launch override can be reflected. Lifecycle reconciliation may
 * also pass the persisted closed Session after a failed resume; every field
 * required for the Resume button and durable routing anchor lives on that row.
 * Returns the card JSON; the caller decides how to deliver it.
 */
export function buildClosedSessionCard(
  source: DaemonSession | Session,
  locale: Locale,
  // 「清理 worktree」section state (#698): omitted → offer it when the working
  // dir is a worktree botmux created; the click flow passes running / result.
  worktreeCleanupState?: ClosedCardCleanupState,
  runtimeDecision: { ttadkUseDefaultModelFlag?: boolean; suppressUnprobedTtadkResume?: boolean } = {},
): string {
  const live = 'session' in source ? source : undefined;
  const session = live?.session ?? (source as Session);
  const larkAppId = live?.larkAppId ?? session.larkAppId;
  if (!larkAppId) throw new Error('closed session card requires a Lark application id');
  const botCfg = getBot(larkAppId).config;
  const closedSessionId = session.sessionId;
  const closedCliId = session.cliId ?? botCfg.cliId;
  const mayInheritLiveRuntime = !session.agentFrozen && closedCliId === botCfg.cliId;
  // Prefer the session snapshot on every closed/resume surface. A session
  // frozen by an older botmux may only carry cliPathOverride; migrate that
  // descriptor from the SESSION'S path here instead of borrowing today's bot
  // runtime (which may be another Codex distribution after a hot switch).
  const frozenRuntime = session.cliRuntime ?? resolveCliRuntime({
    cliId: closedCliId,
    ...(session.cliPathOverride
      ? { cliPathOverride: session.cliPathOverride }
      : !mayInheritLiveRuntime
        ? {}
        : botCfg.cliRuntime
          ? { cliRuntime: botCfg.cliRuntime }
          : { cliPathOverride: botCfg.cliPathOverride }),
    context: 'closed session cliRuntime',
  });
  const frozenPath = runtimePathOverride(frozenRuntime);
  const frozenWrapper = session.wrapperCli
    ?? (session.agentFrozen ? undefined : botCfg.wrapperCli);
  const frozenLaunchMode = session.cliLaunchMode
    ?? (session.agentFrozen ? undefined : botCfg.cliLaunchMode);
  // The `-m` in the printed ttadk resume command must match what botmux itself
  // would launch, and the model is NOT frozen with the rest of the launch
  // posture — it follows the live bot config on every spawn.
  const frozenModel = resolveSessionLaunchModel(live ?? { session }, botCfg);
  const suppressUnprobedTtadkResume = runtimeDecision.suppressUnprobedTtadkResume === true
    && runtimeDecision.ttadkUseDefaultModelFlag === undefined
    && ttadkAcceptsModel(frozenWrapper)
    && !(frozenModel ?? '').trim();
  // `cliPathOverride` historically changed only the executable, never the
  // product copy. Preserve that contract for legacy snapshots; only an
  // explicitly configured runtime opts into a distinct display identity.
  const runtimeDisplayName = frozenRuntime?.source === 'configured'
    ? frozenRuntime.displayName
    : undefined;
  const cliResumeCommand = suppressUnprobedTtadkResume ? null : (() => {
    try {
      const adapter = createCliAdapterSync(closedCliId, frozenPath, {
        configDir: resolveSessionCliConfigDir({
          cliId: closedCliId,
          agentFrozen: session.agentFrozen,
          sessionCliConfigDir: session.cliConfigDir,
          codexProfileHome: session.codexProfileHome,
          adoptedFrom: session.adoptedFrom,
          cliLaunchSnapshot: session.cliLaunchSnapshot,
          cliInstanceBinding: session.cliInstanceBinding,
        }),
      });
      const raw = adapter.buildResumeCommand?.({
        sessionId: closedSessionId,
        cliSessionId: session.cliSessionId,
      }) ?? null;
      // ttadk 网关：resume 命令必须带 `-m <model> --skip-check`（模型取 bot.model），
      // 否则用户复制粘贴这条命令会卡在 ttadk 的交互式选模型菜单（CoCo 不带 -m）。
      if (!raw) return null;
      const decorated = frozenLaunchMode
        ? decorateResumeForCliLaunchMode(raw, frozenLaunchMode)
        : frozenWrapper
          ? decorateResumeForWrapper(raw, frozenWrapper, {
              ttadkModel: frozenModel,
              ttadkUseDefaultModelFlag: runtimeDecision.ttadkUseDefaultModelFlag,
            })
          : frozenPath
          ? replaceResumeExecutable(raw, frozenPath)
          : raw;
      const skipBotSet = !!(session.cliLaunchSnapshot || session.cliInstanceBinding);
      const configuredEnv = live?.initConfig?.env ?? (skipBotSet ? undefined : botCfg.env);
      const localAtomcodeHome = closedCliId === 'atomcode'
        ? atomcodeLocalResumeHomeForSession({
            larkAppId,
            session,
            initConfig: live?.initConfig,
            cliId: closedCliId,
            // Always pass the live bot fallback; the resolver honors an explicit
            // initConfig.readIsolation:false precedence itself.
            botReadIsolation: botCfg.readIsolation,
            botWrapperCli: botCfg.wrapperCli,
            sessionDataDir: process.env.SESSION_DATA_DIR ?? config.session.dataDir,
            env: configuredEnv,
            envUnset: live?.initConfig?.envUnset ?? botCfg.envUnset,
            // Probes must use the same id/cwd the printed resume command uses.
            cliSessionIdOverride: session.cliSessionId,
            workingDirOverride: live?.workingDir ?? session.workingDir,
          })
        : undefined;
      const localQoderHome = closedCliId === 'qodercli'
        ? qoderLocalResumeConfigDirForSession({
            larkAppId,
            session,
            initConfig: live?.initConfig,
            cliId: closedCliId,
            // Always pass the live bot fallback; the resolver honors an explicit
            // initConfig.readIsolation:false precedence itself.
            botReadIsolation: botCfg.readIsolation,
            botWrapperCli: botCfg.wrapperCli,
            sessionDataDir: process.env.SESSION_DATA_DIR ?? config.session.dataDir,
            env: configuredEnv,
            envUnset: live?.initConfig?.envUnset ?? botCfg.envUnset,
            // Probes must use the same id/cwd the printed resume command uses.
            cliSessionIdOverride: session.cliSessionId,
            workingDirOverride: live?.workingDir ?? session.workingDir,
          })
        : undefined;
      // Unsafe/unconstructible isolated root or no valid target: do not claim
      // that an exact native resume is available or fall back to host home.
      if (localAtomcodeHome === null || localQoderHome === null) return null;
      const envOpts = {
        env: localAtomcodeHome
          ? { ...configuredEnv, ATOMCODE_HOME: localAtomcodeHome }
          : localQoderHome
            ? { ...configuredEnv, QODER_CONFIG_DIR: localQoderHome }
            : configuredEnv,
        envUnset: live?.initConfig?.envUnset ?? botCfg.envUnset,
      };
      return withResumeCommandEnv(
        decorated,
        adapter.buildResumeCommandEnv?.(envOpts),
        adapter.buildResumeCommandEnvUnset?.(envOpts),
      );
    } catch { return null; }
  })();
  const hideLocalAddresses = botCfg.hideLocalAddresses === true;
  const hideWorkingDir = botCfg.hideClosedCardWorkingDir === true || hideLocalAddresses;
  const hideResumeCommand = botCfg.hideClosedCardResumeCommand === true
    || hideLocalAddresses
    || suppressUnprobedTtadkResume;
  return buildSessionClosedCard(
    closedSessionId,
    live ? sessionAnchorId(live) : storedSessionAnchorId(session),
    session.title,
    closedCliId,
    session.workingDir,
    cliResumeCommand,
    locale,
    runtimeDisplayName,
    // No precise resume command AND the adapter can only resume a precise id:
    // resuming reactivates the route but starts a FRESH session — the card
    // must not imply history is restored. The runtime toggle is the LIVE bot
    // value: a `dsh` session runs the dsh-tui adapter when the bot has
    // dshRuntime='tui', exactly like `dshRuntimeForSession` for the worker.
    !suppressUnprobedTtadkResume && !cliResumeCommand && resumeStartsFresh({
      cliId: closedCliId,
      cliSessionId: session.cliSessionId,
      sessionId: session.sessionId,
      workingDir: session.workingDir,
      dshRuntime: botCfg.dshRuntime,
    }),
    closedCardWorktreeSection(
      worktreeCleanupState,
      !worktreeCleanupState && sessionWorktreeOffer(session) !== undefined,
      locale,
      hideWorkingDir,
    ),
    closedCliId === 'remote-runner'
      ? {
          scope: live?.scope ?? session.scope,
          chatType: live?.chatType ?? session.chatType,
          retentionSeconds: remoteContextRetentionSeconds(),
        }
      : undefined,
    {
      hideWorkingDir,
      hideResumeCommand,
      ...(hideLocalAddresses ? { hideLocalAddresses: true } : {}),
    },
  );
}

function readClosedCardProbeInput(source: DaemonSession | Session): {
  wrapperCli: string | undefined;
  model: string | undefined;
  env: NodeJS.ProcessEnv;
} {
  const live = 'session' in source ? source : undefined;
  const session = live?.session ?? (source as Session);
  const larkAppId = live?.larkAppId ?? session.larkAppId;
  if (!larkAppId) throw new Error('closed session card requires a Lark application id');
  const botCfg = getBot(larkAppId).config;
  const wrapperCli = session.wrapperCli
    ?? (session.agentFrozen ? undefined : botCfg.wrapperCli);
  const model = resolveSessionLaunchModel(live ?? { session }, botCfg);
  const skipBotSet = !!(session.cliLaunchSnapshot || session.cliInstanceBinding);
  const configuredEnv = live?.initConfig?.env ?? (skipBotSet ? undefined : botCfg.env);
  const envPolicy = live?.initConfig?.envPolicy ?? botCfg.envPolicy;
  const env = {
    ...buildSessionChildEnv(process.env, envPolicy, live?.initConfig?.envUnset ?? botCfg.envUnset),
    ...botInjectedEnv(configuredEnv, envPolicy),
  };
  return { wrapperCli, model, env };
}

/**
 * Synchronous cache-only lookup of the TTADK `--default-model` decision for
 * this closed card. Returns `false` when no probe is needed, the cached boolean
 * when this binary was already probed, or `undefined` when an async probe is
 * needed so latency-sensitive close preambles never introduce an `await`
 * before synchronous identity/reaction cleanup.
 */
export function cachedClosedCardTtadkDefaultModelFlag(source: DaemonSession | Session): boolean | undefined {
  const input = readClosedCardProbeInput(source);
  return cachedTtadkDefaultModelFlag(input.wrapperCli, input.model, input.env);
}

/** Production closed-card builder. TTADK capability discovery is asynchronous;
 * keep it out of the synchronous card renderer and out of persistent sessions. */
export async function buildClosedSessionCardAsync(
  source: DaemonSession | Session,
  locale: Locale,
  worktreeCleanupState?: ClosedCardCleanupState,
): Promise<string> {
  const before = readClosedCardProbeInput(source);
  const probed = await probeTtadkDefaultModelFlag(before.wrapperCli, before.model, before.env);
  const after = readClosedCardProbeInput(source);
  // A capability answer belongs only to the exact launch shape that was probed.
  // Human config edits can land while help is running; never apply a stale true
  // to a different wrapper or binary selected by a new PATH. Fallback is safe.
  const ttadkUseDefaultModelFlag = probed
    && before.wrapperCli === after.wrapperCli
    && before.model === after.model
    && before.env.PATH === after.env.PATH;
  return buildClosedSessionCard(source, locale, worktreeCleanupState, { ttadkUseDefaultModelFlag });
}
