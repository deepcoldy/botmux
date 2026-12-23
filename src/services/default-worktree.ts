/**
 * Auto-create a per-session git worktree when a bot is in「仅默认目录」mode
 * (`defaultWorkingDir` set) AND has `defaultWorkingDirAutoWorktree` enabled.
 *
 * Shared by every NEW-session spawn path that can land in the bot's OWN default
 * dir — interactive new topic (daemon.ts), dashboard「创建会话」(session-manager.ts)
 * and webhook / trigger external events (trigger-session.ts). v3 workflow nodes
 * and HTTP-virtual trigger sessions intentionally opt out (they run many
 * short-lived sessions and would spray never-cleaned worktrees).
 *
 * The caller decides whether the resolved dir came from the bot's own default
 * (`isBotDefaultDir`) — only that layer opts in; oncall-bound / sibling-inherited
 * dirs never auto-worktree. A non-git dir or a creation failure degrades to the
 * base dir so the session STILL starts, with a heads-up notice for the chat —
 * UNLESS the spawn will run under the LOCAL `oncall` file sandbox, in which case
 * the failure is fail-closed (see {@link AutoWorktreeFailClosedError}): oncall
 * binds `workingDir` read-write to the real host dir, so falling back to the
 * real default dir would let the agent's writes land in the real project,
 * defeating the isolation the sandbox promises. Exempt (they keep degrading):
 *   - `scratch` mode — the full-root COW overlay / APFS clone keeps the host
 *     untouched even when cwd is the real default dir;
 *   - remote backends (riff / remote-runner / provably-remote mojo) — no local
 *     CLI process, the worker bypasses the local sandbox entirely.
 * The mode comes from the SAME resolver the worker uses
 * (`resolveLocalSandboxMode`), fed with the session's FROZEN sandbox decision
 * (freezeSessionSandboxDecision), so a dashboard toggle landing during the
 * build can't diverge this gate from the later fork.
 *
 * ALL user-facing notices are posted from here via the caller-supplied `notify`
 * callback (best-effort — a failed send never propagates), so the three spawn
 * paths stay consistent and a Lark hiccup can never kill a session start. A
 * cheap git precheck runs BEFORE the "creating…" notice so a misconfigured
 * non-git default dir fails silently instead of spamming creating→failed pairs.
 *
 * CLI-agnostic: this only changes the spawn cwd, so it works identically for
 * every CLI adapter and both PTY / Tmux backends.
 */
import { getBot } from '../bot-registry.js';
import { botConfigUsesAutoWorktree } from '../core/working-dir-range.js';
import { config } from '../config.js';
import { resolvePairedSpawnBackendType } from '../core/persistent-backend.js';
import { botInjectedEnv } from '../core/env-policy.js';
import { resolveLocalSandboxMode } from '../adapters/backend/sandbox.js';
import { buildEffectiveMojoConfig, normalizeMojoConfig } from '../adapters/backend/mojo-types.js';
import type { BackendType } from '../adapters/backend/types.js';
import type { Session } from '../types.js';
import { createRepoWorktree, createRepoWorktreeAndCommit, isGitWorkTree, probeGitWorkTree, pushWorktreeBranch, GitWorktreeCommandError, type WorktreeCreation } from './git-worktree.js';
import { recordCreatedWorktree } from './botmux-worktree-store.js';
import { worktreeSlugFromContextAI } from './worktree-slug-ai.js';
import { attachedWorktreePaths, scrubWorktreeNoticeText } from './worktree-notice-privacy.js';
import { t } from '../i18n/index.js';
import type { Locale } from '../i18n/types.js';
import { logger } from '../utils/logger.js';

export type AutoWorktreeFailClosedCause = 'bot_config' | 'sandbox' | 'unknown';
export type AutoWorktreeFailureStage = 'precheck' | 'fetch' | 'branch' | 'worktree_add' | 'checkout_hook' | 'push' | 'unknown';
export type AutoWorktreeFailureReasonCode =
  | 'not_git'
  | 'fetch_failed'
  | 'branch_conflict'
  | 'worktree_exists'
  | 'permission_denied'
  | 'checkout_hook_failed'
  | 'git_failed'
  | 'execution_failed';

export interface AutoWorktreeFailureDetails {
  cause: AutoWorktreeFailClosedCause;
  stage: AutoWorktreeFailureStage;
  reasonCode: AutoWorktreeFailureReasonCode;
  /** Bounded raw stderr (or the thrown message for non-git errors). */
  stderrSummary: string;
}

const MAX_STDERR_SUMMARY_CHARS = 1_200;

function summarizeWorktreeStderr(error: unknown): string {
  const raw = error instanceof GitWorktreeCommandError && error.stderr
    ? error.stderr
    : error instanceof Error ? error.message : String(error);
  const trimmed = raw.trim();
  return trimmed.length > MAX_STDERR_SUMMARY_CHARS
    ? `${trimmed.slice(0, MAX_STDERR_SUMMARY_CHARS)}…`
    : trimmed;
}

/** Map a git argv + stderr to a stable failure stage/reason without relying on
 * localized git output. Unknown shapes stay `unknown`/`execution_failed`. */
export function classifyAutoWorktreeFailure(error: unknown): Omit<AutoWorktreeFailureDetails, 'cause'> {
  const message = error instanceof Error ? error.message : String(error);
  const args = error instanceof GitWorktreeCommandError ? error.args : [];
  const argv = args.join(' ');
  const text = `${message}\n${argv}`.toLowerCase();
  let stage: AutoWorktreeFailureStage = 'unknown';
  if (args[0] === 'fetch') stage = 'fetch';
  else if (args[0] === 'push') stage = 'push';
  // The new branch is created (`git branch`) just before its `worktree add`.
  else if (args[0] === 'worktree' || args[0] === 'branch') stage = 'worktree_add';
  else if (args[0] === 'rev-parse' || args[0] === 'status' || args[0] === 'ls-files') stage = 'precheck';

  let reasonCode: AutoWorktreeFailureReasonCode = args.length ? 'git_failed' : 'execution_failed';
  if (/permission denied|operation not permitted|\beacces\b|\beperm\b|read-only file system/.test(text)) {
    reasonCode = 'permission_denied';
  } else if (/post-checkout|checkout hook|hook (?:failed|exited)|hook/.test(text)) {
    stage = 'checkout_hook';
    reasonCode = 'checkout_hook_failed';
  } else if (/already checked out|already used by worktree|branch .*already exists|conflict/.test(text)) {
    if (stage === 'worktree_add') reasonCode = 'branch_conflict';
  } else if (/worktree target already exists|target .*already exists|path .*already exists/.test(text)) {
    stage = 'worktree_add';
    reasonCode = 'worktree_exists';
  } else if (stage === 'fetch') {
    reasonCode = 'fetch_failed';
  } else if (stage === 'precheck' && /not a git repository|not a work tree|no such file or directory|cannot change to/.test(text)) {
    reasonCode = 'not_git';
  }
  return { stage, reasonCode, stderrSummary: summarizeWorktreeStderr(error) };
}

/**
 * Raised when auto-worktree creation must not degrade to `baseDir`: either the
 * local oncall sandbox requires isolation (the historical rule), or the bot
 * explicitly opts into `defaultWorkingDirAutoWorktreeFailClosed`. The structured
 * fields let the caller show WHERE it failed and what the operator can do.
 */
export class AutoWorktreeFailClosedError extends Error {
  readonly worktreePaths: string[];
  readonly cause: AutoWorktreeFailClosedCause;
  readonly stage: AutoWorktreeFailureStage;
  readonly reasonCode: AutoWorktreeFailureReasonCode;
  readonly stderrSummary: string;
  constructor(
    public readonly reason: string,
    worktreePaths: string | readonly string[] = [],
    details: Partial<AutoWorktreeFailureDetails> = {},
  ) {
    super(reason);
    this.name = 'AutoWorktreeFailClosedError';
    this.worktreePaths = [...new Set((Array.isArray(worktreePaths) ? worktreePaths : [worktreePaths]).filter(Boolean))];
    this.cause = details.cause ?? 'sandbox';
    this.stage = details.stage ?? 'unknown';
    this.reasonCode = details.reasonCode ?? 'execution_failed';
    this.stderrSummary = details.stderrSummary ?? reason;
  }
  get worktreePath(): string | undefined {
    return this.worktreePaths[0];
  }
}

/**
 * The session-scoped inputs of the fail-closed decision. `sandbox` is the
 * session's FROZEN tri-state (freezeSessionSandboxDecision) — the SAME value
 * forkWorker hands the worker; `cliId` / `backendType` are the session's own
 * selection/stamp so a per-session CLI choice resolves the same effective
 * backend the fork will. Omitted (legacy callers/tests) → live bot config.
 */
export interface AutoWorktreeSandboxSnapshot {
  sandbox: Session['sandbox'];
  cliId?: string;
  backendType?: BackendType;
}

/**
 * Why a failed auto-worktree must refuse the real-dir fallback:
 *  - `bot_config`: the bot explicitly set
 *    `defaultWorkingDirAutoWorktreeFailClosed: true` (for example because the
 *    shared default checkout must never run topic work);
 *  - `sandbox`: the worker will run under the LOCAL `oncall` sandbox, whose
 *    read-write bind would make the fallback a isolation escape;
 *  - `unknown`: bot/sandbox resolution failed. The worker would refuse such a
 *    spawn anyway, so an unknown decision must never permit the fallback.
 * `undefined` means ordinary backward-compatible degradation is allowed.
 */
export function autoWorktreeFailClosedCause(
  larkAppId: string,
  snapshot?: AutoWorktreeSandboxSnapshot,
): AutoWorktreeFailClosedCause | undefined {
  let c;
  try {
    c = getBot(larkAppId).config;
  } catch {
    return 'unknown';
  }
  if (c.defaultWorkingDirAutoWorktreeFailClosed === true) return 'bot_config';
  try {
    const effectiveBackend = resolvePairedSpawnBackendType(
      snapshot?.cliId ?? c.cliId, snapshot?.backendType, c.backendType, config.daemon.backendType,
    );
    // Build the SAME effective mojo config the worker builds (worker.ts →
    // buildEffectiveMojoConfig): the remote proof needs the merged
    // top-level/mojo env AND the top-level wrapperCli, not just the mojo block —
    // a top-level wrapperCli or a PATH in the merged env voids the cloud proof.
    // An invalid block is treated as "not provably remote" (sandbox applies).
    const mojoValidation = effectiveBackend === 'mojo' ? normalizeMojoConfig(c.mojo) : undefined;
    const effectiveMojo = effectiveBackend === 'mojo'
      ? buildEffectiveMojoConfig(mojoValidation?.ok ? mojoValidation.value : undefined, {
          cliPathOverride: c.cliPathOverride,
          env: c.env ? botInjectedEnv(c.env, c.envPolicy) : undefined,
          wrapperCli: c.wrapperCli,
        })
      : undefined;
    const mode = resolveLocalSandboxMode({
      backendType: effectiveBackend,
      mojoConfig: effectiveMojo,
      // forkWorker hands the worker the FROZEN session tri-state; legacy
      // readIsolation stays live there (its dashboard toggle is fenced on
      // "no active session of this bot", which includes this pending one).
      // An unfrozen snapshot (freeze threw — e.g. an invalid live value) falls
      // back to live config, which then throws here → fail-closed.
      configSandbox: snapshot?.sandbox !== undefined ? snapshot.sandbox : c.sandbox,
      readIsolation: c.readIsolation === true,
      envValue: process.env.BOTMUX_SANDBOX,
    });
    return mode === 'oncall' ? 'sandbox' : undefined;
  } catch {
    return 'unknown';
  }
}

/** Backward-compatible boolean view of {@link autoWorktreeFailClosedCause}. */
export function autoWorktreeMustFailClosed(
  larkAppId: string,
  snapshot?: AutoWorktreeSandboxSnapshot,
): boolean {
  return autoWorktreeFailClosedCause(larkAppId, snapshot) !== undefined;
}

export interface AutoWorktreeResult {
  /** Dir to spawn the session into: the new worktree on success, else `baseDir`
   *  (opt-out / non-git / failure). "A worktree was created" ⇔ `dir !== baseDir`. */
  dir: string;
}

export interface MaybeCreateWorktreeCtx {
  isBotDefaultDir: boolean;
  /** A caller-supplied seed for independent jobs that share a title. */
  slug?: string;
  title?: string;
  prompt?: string;
  locale: Locale;
  /** Best-effort chat notice sink. Omit for silent (e.g. HTTP-virtual sessions). */
  notify?: (message: string) => Promise<unknown> | void;
  /** Explicit user command (for example `/tw`) requested a worktree even when
   *  the bot's default auto-worktree toggle is off. */
  force?: boolean;
  /** Caller already renders "preparing worktree" on the unified turn card;
   * suppress the redundant plain-text creating notice when true. */
  suppressCreatingNotice?: boolean;
  /** The same card will carry the failure, so the service must not also post a
   * separate raw error message (explicit /tw included). */
  suppressFailureNotice?: boolean;
  /** Deterministic worktree target for sharing one /tw topic across multiple bots. */
  worktreePath?: string;
  /** Deterministic branch for `worktreePath`. */
  branch?: string;
  /** Reuse an existing linked worktree at `worktreePath`. */
  reuseExisting?: boolean;
  /** Keep a deterministic target lock through caller-side admission/publication. */
  commitCreated?: (creation: WorktreeCreation) => Promise<void>;
  /**
   * The session's FROZEN sandbox decision (see AutoWorktreeSandboxSnapshot),
   * recorded at pending-session establishment BEFORE any await — the SAME
   * snapshot the later fork consumes. A dashboard `PUT /api/bot-sandbox` toggle
   * landing during the up-to-30s build must not let this gate degrade on the
   * old value while the fork isolates on the new one (a fail-open window).
   */
  sandboxSnapshot?: AutoWorktreeSandboxSnapshot;
  /**
   * Audience privacy decision for the chat-bound notices (#4961): when true
   * (bot has hideLocalAddresses on AND the audience is a group/topic chat or a
   * non-admin private chat), success/fallback/error copy omits host absolute
   * paths and raw error paths are scrubbed. Computed by the caller via
   * {@link worktreeNoticeRedacted}; omitted/false preserves the historical
   * raw copy. Server logs always keep the full paths.
   */
  redactPaths?: boolean;
}

/**
 * Whether this bot opts into auto-worktree on new sessions: it must be in
 * 「仅默认目录」mode (`defaultWorkingDir` set) with the toggle on. Because the
 * toggle is only settable in that mode, this doubles as the "in default mode"
 * check. Callers still gate on the resolved dir actually being the default one.
 */
export function botAutoWorktreeEnabled(larkAppId: string): boolean {
  try {
    return botConfigUsesAutoWorktree(getBot(larkAppId).config);
  } catch {
    return false;
  }
}

/**
 * Given a resolved spawn dir, create a fresh linked worktree off it when the bot
 * opts in AND `isBotDefaultDir` is true. Otherwise returns `baseDir` unchanged.
 * A non-git dir or git failure degrades to `baseDir` with a notice, EXCEPT:
 *   - `force` (explicit `/tw`): rethrows (the caller keeps the session pending);
 *   - the spawn will run under the LOCAL oncall sandbox: throws
 *     {@link AutoWorktreeFailClosedError} instead of handing back the real dir.
 */
export async function maybeCreateDefaultWorktree(
  larkAppId: string,
  baseDir: string,
  ctx: MaybeCreateWorktreeCtx,
): Promise<AutoWorktreeResult> {
  if (!ctx.force && (!ctx.isBotDefaultDir || !botAutoWorktreeEnabled(larkAppId))) {
    return { dir: baseDir };
  }
  // Decided ONCE, before any await, from the session's frozen snapshot and the
  // bot's explicit fail-closed policy.
  const failClosedCause = !ctx.force ? autoWorktreeFailClosedCause(larkAppId, ctx.sandboxSnapshot) : undefined;
  const failClosed = failClosedCause !== undefined;
  // Freeze the presentation preference before any await. Explicit commands keep
  // their feedback; only normal automatic progress/success notices are optional.
  let notifyProgress = ctx.force;
  if (!notifyProgress) {
    try { notifyProgress = getBot(larkAppId).config.defaultWorkingDirAutoWorktreeNotify !== false; }
    catch { /* the fail-closed decision below refuses an unresolvable bot */ }
  }
  // #4961: redaction is an audience decision supplied by the caller (it knows the
  // chat type / operator). When on, error text is scrubbed through the shared
  // local-address policy plus an absolute-path backstop; template choices below
  // omit paths entirely. Logs further down still print the raw paths/errors.
  const redactPaths = ctx.redactPaths === true;
  const scrubError = (raw: string, ...extraPaths: Array<string | undefined>) => (redactPaths
    ? scrubWorktreeNoticeText(larkAppId, raw, baseDir, ctx.locale, [baseDir, ...extraPaths])
    : raw);
  const notify = async (msg: string) => {
    if (!ctx.notify) return;
    try { await ctx.notify(msg); } catch { /* notices are best-effort — never fail a session start */ }
  };

  // Cheap, network-free precheck: a non-git default dir fails instantly. Post the
  // fallback directly WITHOUT a preceding "creating…" (which would be misleading),
  // and skip the doomed createRepoWorktree call entirely.
  const isWorkTree = await isGitWorkTree(baseDir);
  const gitProbeError = !isWorkTree && failClosed
    ? (await probeGitWorkTree(baseDir)).error
    : undefined;
  if (!isWorkTree) {
    const error = t('worktree.err_not_git', undefined, ctx.locale);
    if (ctx.force) {
      logger.warn(`[auto-worktree:${larkAppId}] explicit worktree refused: ${baseDir} is not a git work tree`);
      if (!ctx.suppressFailureNotice) await notify(scrubError(error));
      throw new Error(error);
    }
    if (failClosed) {
      const probeFailure = gitProbeError ? classifyAutoWorktreeFailure(gitProbeError) : undefined;
      logger.warn(`[auto-worktree:${larkAppId}] default dir is not a usable git work tree (${failClosedCause} → fail-closed, stage=precheck, reason=${probeFailure?.reasonCode ?? 'not_git'}): ${baseDir}`);
      throw new AutoWorktreeFailClosedError(error, [], {
        cause: failClosedCause,
        stage: 'precheck',
        reasonCode: probeFailure?.reasonCode === 'permission_denied' ? 'permission_denied' : 'not_git',
        stderrSummary: probeFailure?.stderrSummary ?? error,
      });
    }
    logger.warn(`[auto-worktree:${larkAppId}] default dir is not a git work tree, using it as-is: ${baseDir}`);
    await notify(redactPaths
      ? t('worktree.auto_fallback_safe', { error: scrubError(error) }, ctx.locale)
      : t('worktree.auto_fallback', { dir: baseDir, error }, ctx.locale));
    return { dir: baseDir };
  }

  if (notifyProgress && !ctx.suppressCreatingNotice) await notify(t('worktree.auto_creating', undefined, ctx.locale));
  try {
    const slug = ctx.branch ? undefined : ctx.slug ?? await worktreeSlugFromContextAI(ctx.title, ctx.prompt);
    const createOpts = {
      slug,
      branch: ctx.branch,
      worktreePath: ctx.worktreePath,
      reuseExisting: ctx.reuseExisting,
      strictFetch: failClosedCause === 'bot_config',
    };
    const committed = ctx.commitCreated
      ? await createRepoWorktreeAndCommit(baseDir, createOpts, async creation => {
          await ctx.commitCreated!(creation);
        })
      : undefined;
    const creation = committed?.creation ?? await createRepoWorktree(baseDir, createOpts);
    logger.info(`[auto-worktree:${larkAppId}] ${baseDir} → ${creation.path} (branch ${creation.branch} from ${creation.baseRef})`);
    await recordCreatedWorktree(larkAppId, creation);
    // riff：远程沙箱从 origin 克隆，本地新分支必须先推送才能被任务钉住。
    // fail-open 时推送失败仅告警（riff 侧回退默认分支并在卡片注入告警）；
    // fail-closed 时上浮给外层，以 stage=push 拒绝启动。
    const botCfg = getBot(larkAppId).config;
    if (resolvePairedSpawnBackendType(
      botCfg.cliId,
      undefined,
      botCfg.backendType,
      config.daemon.backendType,
    ) === 'riff') {
      try {
        await pushWorktreeBranch(creation.path, creation.branch);
      } catch (pe) {
        const perr = pe instanceof Error ? pe.message : String(pe);
        if (failClosed) {
          if (pe instanceof GitWorktreeCommandError) throw pe;
          throw new GitWorktreeCommandError(perr, ['push'], perr);
        }
        logger.warn(`[auto-worktree:${larkAppId}] riff branch push failed (${creation.branch}): ${perr}`);
        await notify(t('card.repo.riff_worktree_push_failed', {
          branch: creation.branch, error: scrubError(perr, creation.path, ...attachedWorktreePaths(pe)),
        }, ctx.locale));
      }
    }
    if (notifyProgress) {
      await notify(redactPaths
        ? t('worktree.auto_created_safe', { branch: creation.branch, base: creation.baseRef }, ctx.locale)
        : t('worktree.auto_created', {
          path: creation.path, branch: creation.branch, base: creation.baseRef,
        }, ctx.locale));
    }
    return { dir: creation.path };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    const errPaths = attachedWorktreePaths(e);
    if (ctx.force) {
      logger.warn(`[auto-worktree:${larkAppId}] explicit worktree creation failed for ${baseDir}: ${error}`);
      if (!ctx.suppressFailureNotice) await notify(scrubError(error, ...errPaths));
      throw e;
    }
    if (failClosed) {
      const failure = classifyAutoWorktreeFailure(e);
      logger.warn(`[auto-worktree:${larkAppId}] failed for ${baseDir} (${failClosedCause} → fail-closed, stage=${failure.stage}, reason=${failure.reasonCode}): ${error}`);
      throw new AutoWorktreeFailClosedError(error, errPaths, {
        cause: failClosedCause,
        ...failure,
      });
    }
    logger.warn(`[auto-worktree:${larkAppId}] failed for ${baseDir}, falling back to base dir: ${error}`);
    await notify(redactPaths
      ? t('worktree.auto_fallback_safe', { error: scrubError(error, ...errPaths) }, ctx.locale)
      : t('worktree.auto_fallback', { dir: baseDir, error }, ctx.locale));
    return { dir: baseDir };
  }
}
