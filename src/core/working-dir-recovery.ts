/**
 * A session whose working directory is gone — typically a PR worktree removed
 * after the PR merged — is never woken somewhere else. forkWorker refuses the
 * start ({@link MissingWorkingDirError}) and the chat gets the repo picker in
 * recovery form: rebuild the deleted worktree in place, or move the session to
 * another directory. Either way it stays the same session, so the next message
 * resumes the CLI conversation there.
 *
 * A session whose FIRST message has not started yet is the other case: it has
 * no conversation to resume, only that opening, still staged for repo
 * selection. Its card is the repo picker for that opening — choosing a
 * directory starts the message there, nothing to resend.
 */
import { existsSync } from 'node:fs';
import type { DaemonSession } from './types.js';
import { isDocNativeSession, isHeadlessSessionChatId, runtimeSessionAnchorId, sessionAnchorId } from './types.js';
import { getProjectScanDirs, getSessionWorkingDir } from './session-manager.js';
import { persistPendingRepoCardMessageId, restorePendingRepoRuntime } from './pending-repo-journal.js';
import { protectedSessionMutationReasons, type ProtectedSessionMutationReason } from './session-mutation-guard.js';
import { getBot } from '../bot-registry.js';
import { repoPickerScanOptions } from '../global-config.js';
import { buildRepoSelectCard, type RepoSelectRecovery } from '../im/lark/card-builder.js';
import { t, localeForBot } from '../i18n/index.js';
import { resolveDeletedWorktreeOrigin } from '../services/git-worktree.js';
import { scanMultipleProjects, type ProjectInfo } from '../services/project-scanner.js';
import { scrubWorktreeCardForAudience, scrubWorktreeNoticeText, worktreeNoticeRedacted } from '../services/worktree-notice-privacy.js';
import { logger } from '../utils/logger.js';

export class MissingWorkingDirError extends Error {
  constructor(readonly path: string) {
    super(`session working directory does not exist: ${path}`);
    this.name = 'MissingWorkingDirError';
  }
}

/**
 * Whether an error is the terminal "the session's working directory is gone"
 * refusal ({@link MissingWorkingDirError}), walking `cause` for wrappers.
 *
 * This refusal is terminal for the delivery: the fork boundary invokes
 * `onMissingWorkingDir` (which publishes the recovery card/notice) BEFORE
 * throwing, so the chat has already been handed the rebuild/switch-directory
 * path. A durable redelivery seed (forward-followup, inbox replay) must retire
 * on this error instead of surviving and re-posting the same card on every
 * daemon restart. Transient failures (network, locks, capacity) are NOT
 * classified and keep their seed for retry.
 *
 * The stable `name` check additionally recognises a duplicate module copy /
 * cross-realm instance that `instanceof` would miss.
 */
export function isTerminalMissingWorkingDirError(err: unknown): boolean {
  let current: unknown = err;
  const seen = new Set<unknown>();
  while (current && (typeof current === 'object' || typeof current === 'function') && !seen.has(current)) {
    seen.add(current);
    if (current instanceof MissingWorkingDirError) return true;
    if ((current as { name?: unknown }).name === 'MissingWorkingDirError') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** The recovery card still describes the session: the directory it lost is
 *  still its directory and still missing. `/cd`, a manual re-create or a
 *  finished rebuild each retire it. */
export function workingDirRecoveryPending(ds: DaemonSession): boolean {
  const recovery = ds.workingDirRecovery;
  return !!recovery && getSessionWorkingDir(ds) === recovery.path && !existsSync(recovery.path);
}

/** The directory a session that names none would start in — the bot's default
 *  working dir — when that directory does not exist (deleted, mistyped, or
 *  configured on another host). Starting there is refused, so an opening must
 *  wait for a directory instead. */
export function missingStartDir(ds: DaemonSession): string | undefined {
  const dir = getSessionWorkingDir(ds);
  return dir && !existsSync(dir) ? dir : undefined;
}

// What a staged opening holds on its session: the queued opening itself, its
// repo-selection setup, the in-memory start gate, and the messages that arrived
// after it, queued behind it (the activation tail; with no activation in
// flight they wait for this opening and are released after it, as from the
// picker).
const OPENING_OWNERSHIP: ReadonlySet<ProtectedSessionMutationReason> = new Set([
  'queued_todo',
  'repository_setup',
  'initial_start',
  'activation_tail',
]);

/** True when nothing but an opening that never started keeps this session from
 *  switching directories: a start staged for repo selection (pendingRepoSetup,
 *  no activation in flight) that left the picker and was then refused — the
 *  directory it fell back to is missing. Any other unsettled work (an
 *  activation in flight, a Codex App dispatch, a principal-lane turn) makes
 *  this false. */
export function onlyUnstartedOpeningHolds(ds: DaemonSession): boolean {
  if (ds.pendingRepo || !ds.session.pendingRepoSetup || ds.session.queuedActivationPending) return false;
  if (ds.worker && !ds.worker.killed) return false;
  return protectedSessionMutationReasons(ds).every(reason => OPENING_OWNERSHIP.has(reason));
}

/** Put a session held only by its unstarted opening ({@link onlyUnstartedOpeningHolds})
 *  back in front of its repo picker, so the directory chosen next starts the
 *  opening. A card click passes its `cardMessageId`, which becomes that picker;
 *  `/repo <路径>` passes none and keeps the setup's. False when other work holds it. */
export function reclaimUnstartedOpening(ds: DaemonSession, cardMessageId?: string): boolean {
  if (!onlyUnstartedOpeningHolds(ds)) return false;
  restorePendingRepoRuntime(ds);
  if (cardMessageId === undefined) return true;
  ds.repoCardMessageId = cardMessageId;
  try {
    persistPendingRepoCardMessageId(ds, cardMessageId);
  } catch (err) {
    // The in-memory picker still works; only a restart would replace it.
    logger.warn(
      `[${ds.session.sessionId.substring(0, 8)}] could not persist recovery card ${cardMessageId} as the repo picker: `
      + `${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return true;
}

/** The recovery form of the repo picker for `recovery`, as this session needs it now. */
export function recoveryCardForm(
  ds: DaemonSession,
  recovery: NonNullable<DaemonSession['workingDirRecovery']>,
): RepoSelectRecovery {
  return {
    missingPath: recovery.path,
    rebuildBranch: recovery.rebuild?.branch,
    ...(ds.pendingRepo || onlyUnstartedOpeningHolds(ds) ? { opening: true } : {}),
  };
}

/**
 * Answer a restart (`/restart`, a card's restart button) of a session that
 * cannot start where it is, instead of restarting it. A first message refused
 * for its missing directory has no CLI to restart: point at `/repo`. Any other
 * session whose working directory is gone — a scheduled or board session
 * refused at its first start, a deleted PR worktree — would only have the
 * restart refused by forkWorker, after any live CLI was killed for it: it gets
 * the recovery card, or while that card is up, one line pointing at it.
 * Resolves true when the restart must not go ahead.
 */
export async function answerRestartWithoutWorkingDir(
  ds: DaemonSession,
  reply: (content: string) => Promise<unknown>,
  deps: WorkingDirRecoveryDeps,
): Promise<boolean> {
  const loc = localeForBot(ds.larkAppId);
  // #4961: the two direct refusal lines below echo the missing absolute path
  // through the caller's reply (visible /restart or ephemeral-or-reply). Apply
  // the same audience gate as publishWorkingDirRecovery so a group anchor never
  // receives the raw host path; the caller keeps its own ephemeral/visible split.
  const redact = worktreeNoticeRedacted(ds.larkAppId, ds.chatType, ds.session.ownerOpenId);
  // The path arguments are the exact interpolated values: literal replacement
  // keeps space-containing paths whole and preserves the `/cd` / `/repo`
  // command examples in the template.
  const scrub = (text: string, ...literalPaths: Array<string | undefined>): string =>
    redact ? scrubWorktreeNoticeText(ds.larkAppId, text, undefined, loc, literalPaths) : text;
  if (onlyUnstartedOpeningHolds(ds)) {
    const openingPath = getSessionWorkingDir(ds);
    await reply(scrub(t('worker.working_dir_missing_opening_text', { path: openingPath }, loc), openingPath));
    return true;
  }
  const path = missingStartDir(ds);
  if (!path) return false;
  if (ds.workingDirRecovery?.path === path) {
    await reply(scrub(t('cmd.restart.working_dir_missing', { path }, loc), path));
  } else {
    await publishWorkingDirRecovery(ds, path, deps);
  }
  return true;
}

export interface WorkingDirRecoveryDeps {
  sessionReply: (
    rootId: string,
    content: string,
    msgType?: string,
    larkAppId?: string,
    turnId?: string,
    opts?: { sourceSessionId?: string },
  ) => Promise<string>;
  lastRepoScan: Map<string, ProjectInfo[]>;
}

/**
 * Tell the chat that a CLI start was refused because `path` is gone. The
 * first refusal for a path publishes the recovery card; later ones while it is
 * up only answer a human message (`om_` turn) with one line saying it was not
 * delivered — scheduler or restore starts stay quiet rather than repeat the
 * card. `force` re-publishes it (bare `/repo`).
 *
 * For a session whose opening has not started (still pendingRepo, or held only
 * by that opening) the card is that opening's repo picker: it is persisted as
 * the setup's picker, and its text says the message starts once a directory is
 * chosen. Resolves to the published card's message id, if any.
 */
export async function publishWorkingDirRecovery(
  ds: DaemonSession,
  path: string,
  deps: WorkingDirRecoveryDeps,
  ctx: { turnId?: string; force?: boolean } = {},
): Promise<string | undefined> {
  // Headless (HTTP API) sessions have no chat; their caller gets the error.
  if (isHeadlessSessionChatId(ds.chatId)) return undefined;
  const loc = localeForBot(ds.larkAppId);
  const anchor = sessionAnchorId(ds);
  const replyOpts = { sourceSessionId: ds.session.sessionId };
  // #4961: the recovery text/card names the missing (often deleted worktree)
  // absolute path. Group/topic audiences must not see it; p2p owner keeps it.
  const redact = worktreeNoticeRedacted(ds.larkAppId, ds.chatType, ds.session.ownerOpenId);
  const scrubText = (s: string): string =>
    redact ? scrubWorktreeNoticeText(ds.larkAppId, s, path, loc, [path]) : s;
  const scrubCard = (cardJson: string): string =>
    scrubWorktreeCardForAudience(ds.larkAppId, ds.chatType, ds.session.ownerOpenId, cardJson, path, loc);
  const missingText = (): string => scrubText(t(
    ds.pendingRepo || onlyUnstartedOpeningHolds(ds) ? 'worker.working_dir_missing_opening_text' : 'worker.working_dir_missing_text',
    { path },
    loc,
  ));
  if (isDocNativeSession(ds)) {
    // A document comment thread cannot carry a card.
    await deps.sessionReply(anchor, missingText(), 'text', ds.larkAppId, ctx.turnId, replyOpts);
    return undefined;
  }
  if (!ctx.force && ds.workingDirRecovery?.path === path) {
    if (ctx.turnId?.startsWith('om_')) {
      await deps.sessionReply(anchor, scrubText(t('worker.working_dir_missing_again', { path }, loc)), 'text', ds.larkAppId, ctx.turnId, replyOpts);
    }
    return undefined;
  }
  const state: NonNullable<DaemonSession['workingDirRecovery']> = { path };
  ds.workingDirRecovery = state;
  state.rebuild = (await resolveDeletedWorktreeOrigin(path).catch(() => null)) ?? undefined;
  if (ds.workingDirRecovery !== state) return undefined;
  const scanDirs = getProjectScanDirs(ds).filter(dir => existsSync(dir));
  const projects = scanDirs.length > 0 ? scanMultipleProjects(scanDirs, 3, repoPickerScanOptions()) : [];
  deps.lastRepoScan.set(ds.chatId, projects);
  // Card callbacks look the session up by its registry anchor (root_id).
  const card = buildRepoSelectCard(
    projects,
    path,
    runtimeSessionAnchorId(ds),
    loc,
    getBot(ds.larkAppId).config.worktreeMultiPicker,
    recoveryCardForm(ds, state),
  );
  try {
    const messageId = await deps.sessionReply(anchor, scrubCard(card), 'interactive', ds.larkAppId, ctx.turnId, replyOpts);
    if (ds.workingDirRecovery !== state) return undefined;
    state.cardMessageId = messageId;
    ds.repoCardMessageId = messageId;
    // A staged opening restores its picker from the setup after a restart.
    if (ds.session.pendingRepoSetup) {
      try {
        persistPendingRepoCardMessageId(ds, messageId);
      } catch (err) {
        logger.warn(
          `[${ds.session.sessionId.substring(0, 8)}] could not persist recovery card ${messageId} as the repo picker: `
          + `${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return messageId;
  } catch (err) {
    logger.warn(
      `[${ds.session.sessionId.substring(0, 8)}] working-dir recovery card for ${path} could not be published: `
      + `${err instanceof Error ? err.message : String(err)}`,
    );
    // No card means no buttons: the next refusal should try the card again,
    // and this one still says what happened and how to move on.
    if (ds.workingDirRecovery === state) ds.workingDirRecovery = undefined;
    await deps.sessionReply(anchor, missingText(), 'text', ds.larkAppId, ctx.turnId, replyOpts);
    return undefined;
  }
}
