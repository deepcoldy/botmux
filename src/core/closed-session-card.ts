import { getBot } from '../bot-registry.js';
import { config } from '../config.js';
import { isolatedAtomcodeHomeForSession } from '../services/atomcode-launch-home.js';
import { isolatedQoderHomeForSession, resolveQoderConfigDirForLocalResume } from '../services/qoder-launch-home.js';
import { createCliAdapterSync } from '../adapters/cli/registry.js';
import { withResumeCommandEnv } from '../adapters/cli/resume-command-env.js';
import { resolveCliRuntime, runtimePathOverride } from '../adapters/cli/runtime.js';
import { decorateResumeForWrapper } from '../setup/cli-selection.js';
import { decorateResumeForCliLaunchMode } from './cli-launch-mode.js';
import { buildSessionClosedCard } from '../im/lark/card-builder.js';
import type { Session } from '../types.js';
import { sessionAnchorId, storedSessionAnchorId, type DaemonSession } from './types.js';
import { resumeStartsFresh } from '../services/resume-fresh-policy.js';
import { resolveAtomcodeDataDirForLocalResume } from '../services/transcript-resolver.js';
import { remoteContextRetentionSeconds } from './remote-runner-reopen.js';
import { resolveSessionLaunchModel } from './session-model.js';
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
  // `cliPathOverride` historically changed only the executable, never the
  // product copy. Preserve that contract for legacy snapshots; only an
  // explicitly configured runtime opts into a distinct display identity.
  const runtimeDisplayName = frozenRuntime?.source === 'configured'
    ? frozenRuntime.displayName
    : undefined;
  const cliResumeCommand = (() => {
    try {
      const adapter = createCliAdapterSync(closedCliId, frozenPath);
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
          ? decorateResumeForWrapper(raw, frozenWrapper, { ttadkModel: frozenModel })
          : frozenPath
          ? replaceResumeExecutable(raw, frozenPath)
          : raw;
      const skipBotSet = !!(session.cliLaunchSnapshot || session.cliInstanceBinding);
      const configuredEnv = live?.initConfig?.env ?? (skipBotSet ? undefined : botCfg.env);
      const configuredEnvUnset = live?.initConfig?.envUnset ?? botCfg.envUnset;
      const sessionDataDir = process.env.SESSION_DATA_DIR ?? config.session.dataDir;
      const localResumeDataDir = closedCliId === 'atomcode'
        ? resolveAtomcodeDataDirForLocalResume({
            cliId: 'atomcode',
            sessionId: closedSessionId,
            cliSessionId: session.cliSessionId,
            cwd: session.workingDir,
            larkAppId,
          }, isolatedAtomcodeHomeForSession({
            larkAppId,
            session,
            initConfig: live?.initConfig,
            cliId: closedCliId,
            botWrapperCli: botCfg.wrapperCli,
            sessionDataDir,
          }))
        : null;
      const localResumeQoderDir = closedCliId === 'qodercli'
        ? resolveQoderConfigDirForLocalResume({
            cliId: 'qodercli',
            sessionId: closedSessionId,
            cliSessionId: session.cliSessionId,
            cwd: live?.workingDir ?? session.workingDir,
            larkAppId,
            isolatedConfigDir: isolatedQoderHomeForSession({
              larkAppId,
              session,
              initConfig: live?.initConfig,
              cliId: closedCliId,
              botReadIsolation: live?.initConfig?.readIsolation
                ?? (session.sandbox === false || session.sandbox === 'off' ? undefined : botCfg.readIsolation),
              botWrapperCli: botCfg.wrapperCli,
              sessionDataDir,
            }),
            env: configuredEnv,
            envUnset: configuredEnvUnset,
            assistantOwnerOpenId: session.assistantOwnerOpenId ?? live?.initConfig?.assistantOwnerOpenId,
            sessionDataDir,
          })
        : null;
      const envOpts = {
        env: localResumeDataDir
          ? { ...configuredEnv, ATOMCODE_HOME: localResumeDataDir }
          : localResumeQoderDir
            ? { ...configuredEnv, QODER_CONFIG_DIR: localResumeQoderDir }
            : configuredEnv,
        envUnset: configuredEnvUnset,
      };
      return withResumeCommandEnv(
        decorated,
        adapter.buildResumeCommandEnv?.(envOpts),
        adapter.buildResumeCommandEnvUnset?.(envOpts),
      );
    } catch { return null; }
  })();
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
    !cliResumeCommand && resumeStartsFresh({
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
      botCfg.hideClosedCardWorkingDir === true,
    ),
    closedCliId === 'remote-runner'
      ? {
          scope: live?.scope ?? session.scope,
          chatType: live?.chatType ?? session.chatType,
          retentionSeconds: remoteContextRetentionSeconds(),
        }
      : undefined,
    {
      hideWorkingDir: botCfg.hideClosedCardWorkingDir === true,
      hideResumeCommand: botCfg.hideClosedCardResumeCommand === true,
    },
  );
}
