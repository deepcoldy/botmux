/**
 * Oncall bindings — persist chat_id → default workingDir into the bot config
 * JSON file, and keep the in-memory BotConfig in sync so events pick up
 * changes without a daemon restart.
 *
 * Permission model is intentionally simple: anyone in the bot's allowedUsers
 * can bind/unbind/edit (enforced at the call sites — daemon command handler
 * + dashboard token gate). No per-chat owner list.
 *
 * Multi-process safety: 12 daemon processes + 1 dashboard process all share
 * a single `bots.json`. Every write path goes through `withFileLock(path)`
 * so a burst of concurrent auto-binds (each daemon sees a new chat for its
 * own bot at roughly the same time) doesn't lose updates via read-modify-
 * write race. The lock is also re-acquired around the read so the modify
 * step always works against the latest on-disk snapshot.
 */
import { normalizeTraceFollowup, parseTraceFollowup } from '../core/oncall-trace-followup.js';
import { createHash } from 'node:crypto';
import { traceCommandHelp, tracePromptDefaults, tracePromptOverrides, type TracePrompts } from '../utils/oncall-trace-prompts.js';
import { readFileSync, statSync } from 'node:fs';
import { findOncallChat, getBot, listOncallChats, normalizeAutoboundChats, normalizeOncallChats, type BotDefaultOncall, type OncallChat } from '../bot-registry.js';
import { rmwBotEntry } from './config-store.js';
import { logger } from '../utils/logger.js';
import {
  applyTraceScopePatch, normalizeTraceGroupSettings, validateTraceScopePatchTypes, type TraceScope,
} from '../utils/trace-group-regex.js';
import { expandHomePath } from '../utils/working-dir.js';

function syncBotConfigs(
  fallback: ReturnType<typeof getBot>,
  larkAppId: string,
  apply: (config: ReturnType<typeof getBot>['config']) => void,
): void {
  let live: ReturnType<typeof getBot> | undefined;
  try { live = getBot(larkAppId); } catch { /* unregistered during reload */ }
  if (live) apply(live.config);
  if (live !== fallback) apply(fallback.config);
}

function publishCommittedOncallLists(
  fallback: ReturnType<typeof getBot>,
  larkAppId: string,
  committedChats: unknown,
  committedTombstones: unknown,
): void {
  // Normalize through the same boundary as loadBotConfigs: the committed raw
  // snapshot can contain hand-edited / legacy entries (null chats, missing
  // workingDir, extra keys, non-string tombstones) that must not reach the
  // typed BotConfig. A missing tombstone field is the authoritative empty list,
  // so publish [] rather than skipping (which would leave stale memory).
  const chats = normalizeOncallChats(committedChats);
  const tombstones = normalizeAutoboundChats(committedTombstones);
  syncBotConfigs(fallback, larkAppId, (cfg) => {
    cfg.oncallChats = chats.map(c => ({ ...c }));
    cfg.defaultOncallAutoboundChats = [...tombstones];
  });
}

// ─── Manual binding ───────────────────────────────────────────────────────

/**
 * Upsert an oncall binding. Returns whether it was newly created.
 *
 * A manual bind is an explicit opt-IN, so it clears any tombstone in
 * `defaultOncallAutoboundChats` — the tombstone means "auto-bind must not
 * touch this chat again" (written by unbind and by auto-bind itself), and it
 * doubles as the provenance list for the leave-oncall release in
 * {@link setWorkingDirMode}. Clearing it here keeps both consumers honest: a
 * manually (re-)bound chat is neither auto-bind territory nor releasable as
 * "auto-bound". A later unbind re-tombstones as before.
 */
export async function bindOncall(
  larkAppId: string,
  chatId: string,
  workingDir: string,
): Promise<{ ok: true; entry: OncallChat; created: boolean } | { ok: false; reason: string }> {
  let bot;
  try { bot = getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }
  const next: OncallChat = { chatId, workingDir };
  let committedChats: OncallChat[] = [];
  let committedTombstones: string[] | undefined;

  const r = await rmwBotEntry<{ created: boolean }>(larkAppId, (entry) => {
    const cur: any[] = Array.isArray(entry.oncallChats) ? entry.oncallChats : [];
    const curIdx = cur.findIndex((c: any) => c?.chatId === chatId);
    const created = curIdx < 0;
    if (created) cur.push(next);
    else cur[curIdx] = next; // wholesale replace strips legacy keys
    entry.oncallChats = cur;
    if (Array.isArray(entry.defaultOncallAutoboundChats) && entry.defaultOncallAutoboundChats.includes(chatId)) {
      entry.defaultOncallAutoboundChats = entry.defaultOncallAutoboundChats.filter((c: string) => c !== chatId);
    }
    committedChats = cur.map((c: OncallChat) => ({ ...c }));
    committedTombstones = Array.isArray(entry.defaultOncallAutoboundChats)
      ? [...entry.defaultOncallAutoboundChats] : undefined;
    return { write: true, result: { created } };
  }, {
    onCommitted: () => {
      // Sync immediately after bots.json rename (before managed-dir release / lock unlock)
      // so a post-commit release timeout never leaves in-memory oncallChats stale (#5831).
      publishCommittedOncallLists(bot, larkAppId, committedChats, committedTombstones);
    },
  });
  if (!r.ok) return { ok: false, reason: r.reason };

  logger.info(`[oncall:${larkAppId}] bind chat=${chatId} dir=${workingDir}`);
  return { ok: true, entry: next, created: r.result.created };
}

/**
 * Unbind oncall for `chatId` and ALWAYS write a tombstone into
 * `defaultOncallAutoboundChats`. The tombstone protects against the case
 * where a user manually fiddled with a chat (bound then unbound, or just
 * unbound) and we then mis-classify it as "new" on the next observation
 * and re-auto-bind. Treating unbind as "default's one shot is spent" is
 * symmetric with auto-bind already adding to the same list.
 *
 * Idempotent: never errors on "not bound". `wasBound` reports whether an
 * existing binding was actually removed so callers can phrase UI text
 * accordingly (the Lark `/oncall unbind` command still wants to say "未绑定"
 * vs "已解绑").
 */
export async function unbindOncall(
  larkAppId: string,
  chatId: string,
): Promise<{ ok: true; wasBound: boolean } | { ok: false; reason: string }> {
  let bot;
  try { bot = getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }

  return runWithOncallTraceSettingsCoordinators(larkAppId, async () => {
    let committedChats: OncallChat[] = [];
    let committedTombstones: string[] = [];
    const r = await rmwBotEntry<{ wasBound: boolean }>(larkAppId, (entry) => {
      const cur: OncallChat[] = Array.isArray(entry.oncallChats) ? entry.oncallChats : [];
      const wasBound = cur.some(c => c?.chatId === chatId);
      entry.oncallChats = cur.filter((c: OncallChat) => c?.chatId !== chatId);

      const tomb: string[] = Array.isArray(entry.defaultOncallAutoboundChats)
        ? entry.defaultOncallAutoboundChats : [];
      if (!tomb.includes(chatId)) tomb.push(chatId);
      entry.defaultOncallAutoboundChats = tomb;

      committedChats = entry.oncallChats.map((c: OncallChat) => ({ ...c }));
      committedTombstones = [...tomb];
      return { write: true, result: { wasBound } };
    }, {
      onCommitted: () => {
        // Publish committed unbind + tombstone immediately after rename so a
        // post-commit managed-directory release lock timeout cannot skip memory sync (#5831).
        publishCommittedOncallLists(bot, larkAppId, committedChats, committedTombstones);
      },
    });
    if (!r.ok) return { ok: false, reason: r.reason };

    logger.info(`[oncall:${larkAppId}] unbind chat=${chatId} wasBound=${r.result.wasBound} (tombstoned)`);
    return { ok: true, wasBound: r.result.wasBound };
  });
}

export function getOncallStatus(larkAppId: string, chatId: string): OncallChat | undefined {
  // Defensive: dashboard callers may probe with an app id whose bot isn't
  // registered yet (boot races, or tests exercising the IPC layer without
  // a full registry). Treat "no such bot" as "no oncall binding" — this
  // is best-effort enrichment, not a critical path.
  try { getBot(larkAppId); } catch { return undefined; }
  return findOncallChat(larkAppId, chatId);
}

// ─── Per-bot defaultOncall ───────────────────────────────────────────────

/** Read the current defaultOncall config + autobound list for a bot, for the
 *  dashboard GET route (auto-bind itself reads bot.config directly, see
 *  {@link ensureDefaultOncallBound}). Sync because it only reads the in-memory
 *  snapshot — file-level consistency comes from the daemon never racing with
 *  itself on reads. (The binding count re-reads bots.json only when its mtime
 *  changed, same as findOncallChat.)
 *
 *  `autoboundChats` is the tombstone list ("auto-bind's one shot is spent"),
 *  NOT the live bindings: it keeps chats that were unbound or released on
 *  leaving oncall mode (a manual bind removes the chat again).
 *  `oncallChatCount` is the live binding count, so the dashboard can show both
 *  instead of passing the tombstone size off as "currently bound". */
export function getBotDefaultOncall(larkAppId: string): {
  defaultOncall: BotDefaultOncall | undefined;
  autoboundChats: string[];
  oncallChatCount: number;
} {
  let bot;
  try { bot = getBot(larkAppId); } catch {
    return { defaultOncall: undefined, autoboundChats: [], oncallChatCount: 0 };
  }
  return {
    defaultOncall: bot.config.defaultOncall,
    autoboundChats: [...(bot.config.defaultOncallAutoboundChats ?? [])],
    oncallChatCount: listOncallChats(larkAppId).length,
  };
}

/**
 * Persist a defaultOncall change for the given bot. The dashboard PUT route
 * is the only authorized caller — `since` is server-side authoritative so the
 * frontend can't backdate the cut-off and accidentally include existing chats.
 *
 * `since` is stamped on every enabled save, not just the first transition.
 * This matches the dashboard copy/requirement and prevents a later workingDir
 * edit from reaching chats that were first observed before that edit.
 *
 * When disabled with an empty `workingDir`, the prior workingDir is preserved
 * so the UI can round-trip (toggle off → toggle back on) without forcing the
 * user to retype the path. Disable with a non-empty workingDir overwrites.
 */
export async function updateBotDefaultOncall(
  larkAppId: string,
  patch: { enabled: boolean; workingDir: string; traceDir?: string; traceScope?: TraceScope; traceIncludePrivate?: boolean },
): Promise<{ ok: true; defaultOncall: BotDefaultOncall } | { ok: false; reason: string }> {
  let bot;
  try { bot = getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }
  const typeError = validateTraceScopePatchTypes({
    traceScope: patch.traceScope,
    traceIncludePrivate: patch.traceIncludePrivate,
  });
  if (typeError) return { ok: false, reason: typeError };

  let next: BotDefaultOncall | null = null;
  let rejectReason: string | undefined;
  return runWithOncallTraceSettingsCoordinators(larkAppId, async () => {
    const r = await rmwBotEntry<BotDefaultOncall>(larkAppId, (entry) => {
      const prior: BotDefaultOncall | undefined = entry.defaultOncall;
      // Cut-off line: every enabled save re-stamps so a workingDir edit while
      // enabled doesn't reach back to chats observed under the old setting.
      const nextSince = patch.enabled ? Date.now() : (prior?.since ?? 0);
      const trimmed = (patch.workingDir ?? '').trim();
      const resolvedWorkingDir = patch.enabled
        ? trimmed
        // Disabled + empty input → keep the prior path so the toggle is round-
        // trippable. Disabled + explicit non-empty → user is replacing it.
        : (trimmed || prior?.workingDir || '');
      const traceDir = (patch.enabled ? patch.traceDir ?? prior?.traceDir : prior?.traceDir)?.trim();
      const traceThreadFollowup = normalizeTraceFollowup(prior?.traceThreadFollowup);
      const traceChatFollowup = normalizeTraceFollowup(prior?.traceChatFollowup);
      next = {
        ...normalizeTraceGroupSettings(prior),
        ...(traceThreadFollowup ? { traceThreadFollowup } : {}),
        ...(traceChatFollowup ? { traceChatFollowup } : {}),
        enabled: !!patch.enabled,
        workingDir: resolvedWorkingDir,
        since: nextSince,
        ...(traceDir ? { traceDir } : {}),
        ...(traceDir && traceDir === prior?.traceDir && prior.traceRetentionDays ? { traceRetentionDays: prior.traceRetentionDays } : {}),
        ...(prior?.traceBytedcli === true ? { traceBytedcli: true } : {}),
      };
      const scopeResult = applyTraceScopePatch(next, prior, {
        traceScope: patch.traceScope,
        traceIncludePrivate: patch.traceIncludePrivate,
        requireRegexIfGroupScope: Boolean(traceDir && patch.traceDir !== undefined),
      });
      if (!scopeResult.ok) {
        rejectReason = scopeResult.error;
        return { write: false, result: next };
      }
      entry.defaultOncall = next;
      return { write: true, result: next };
    }, { onCommitted: () => { bot.config.defaultOncall = next!; } });
    if (rejectReason) return { ok: false, reason: rejectReason };
    if (!r.ok) return { ok: false, reason: r.reason };

    logger.info(
      `[oncall:${larkAppId}] defaultOncall ${next!.enabled ? 'enabled' : 'disabled'} ` +
      `(workingDir=${next!.workingDir || '∅'}, since=${next!.since})`,
    );
    return { ok: true, defaultOncall: next! };
  });
}

/**
 * Atomically set the per-bot「默认工作目录模式」(dashboard 三选一). The two underlying
 * fields — `defaultWorkingDir` and `defaultOncall` — are mutually exclusive, so BOTH
 * are written inside a SINGLE `rmwBotEntry` lock. Doing them as two separate locked
 * writes (applyConfigField + updateBotDefaultOncall) lets two concurrent saves for
 * different modes interleave and leave `defaultOncall.enabled` AND `defaultWorkingDir`
 * both set — an inconsistent state where the UI shows oncall (derived from
 * `defaultOncall.enabled`) but runtime pins `defaultWorkingDir` (see
 * `effectiveDefaultWorkingDir`). PR #311 Codex review.
 *
 *   • 'off'     → clear defaultWorkingDir; disable defaultOncall (keep its prior dir
 *                 so a later toggle back to oncall round-trips without retyping).
 *   • 'default' → set defaultWorkingDir=dir; disable defaultOncall (keep prior dir).
 *   • 'oncall'  → enable defaultOncall(dir) + re-stamp `since`; clear defaultWorkingDir.
 *
 * `autoWorktree` only applies to 'default' mode (每个新会话自动建 worktree)：写入其中，
 * 其余模式一律清掉（该开关脱离 defaultWorkingDir 无意义，避免残留脏态）。
 *
 * `topicStartConfirm` is a mode-independent bot preference managed by the same
 * dashboard form (only shown under 'off'): omitted keeps the stored value, an
 * explicit boolean writes the same sparse `topicStartConfirm` key as the
 * card-prefs / bot-config routes (true persists, false deletes).
 *
 * Caller validates `workingDir` (dir existence) first; it is ignored for 'off'.
 */
export async function setWorkingDirMode(
  larkAppId: string,
  mode: 'off' | 'default' | 'oncall',
  workingDir: string,
  autoWorktree = false,
  autoWorktreeNotify?: boolean,
  traceDir?: string,
  traceBytedcli?: boolean,
  autoWorktreeFailClosed?: boolean,
  traceScope?: TraceScope,
  traceIncludePrivate?: boolean,
  topicStartConfirm?: boolean,
): Promise<
  | { ok: true; defaultOncall: BotDefaultOncall; defaultWorkingDir: string | null; defaultWorkingDirAutoWorktree: boolean; defaultWorkingDirAutoWorktreeNotify: boolean; defaultWorkingDirAutoWorktreeFailClosed: boolean; topicStartConfirm: boolean }
  | { ok: false; reason: string }
> {
  let bot;
  try { bot = getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }

  if (autoWorktreeNotify !== undefined && typeof autoWorktreeNotify !== 'boolean') {
    return { ok: false, reason: 'invalid_auto_worktree_notify' };
  }
  if (autoWorktreeFailClosed !== undefined && typeof autoWorktreeFailClosed !== 'boolean') {
    return { ok: false, reason: 'invalid_auto_worktree_fail_closed' };
  }
  if (topicStartConfirm !== undefined && typeof topicStartConfirm !== 'boolean') {
    return { ok: false, reason: 'invalid_topic_start_confirm' };
  }
  const typeError = validateTraceScopePatchTypes({ traceScope, traceIncludePrivate });
  if (typeError) return { ok: false, reason: typeError };

  const dir = (workingDir ?? '').trim();
  // The toggle only rides along with 'default' mode; force it off otherwise.
  const nextAutoWorktree = mode === 'default' && autoWorktree === true;
  let nextOncall: BotDefaultOncall | null = null;
  let nextWorkingDir: string | null = null;
  let nextAutoWorktreeNotify = true;
  let nextAutoWorktreeFailClosed = false;
  let removedAutoboundChats: string[] = [];
  let rejectReason: string | undefined;
  let nextTopicStartConfirm: boolean | undefined;

  return runWithOncallTraceSettingsCoordinators(larkAppId, async () => {
    const r = await rmwBotEntry<{
      nextOncall: BotDefaultOncall;
      nextWorkingDir: string | null;
      nextAutoWorktreeNotify: boolean;
      nextAutoWorktreeFailClosed: boolean;
      removedAutoboundChats: string[];
    }>(larkAppId, (entry) => {
      const prior: BotDefaultOncall | undefined = entry.defaultOncall;
      if (mode === 'oncall') {
        nextOncall = { enabled: true, workingDir: dir, since: Date.now() };
        nextWorkingDir = null;
      } else {
        // off / default → disable defaultOncall, keep its prior workingDir for round-trip.
        nextOncall = { enabled: false, workingDir: prior?.workingDir ?? '', since: prior?.since ?? 0 };
        nextWorkingDir = mode === 'default' ? dir : null;
      }
      const nextTraceDir = (mode === 'oncall' ? traceDir ?? prior?.traceDir : prior?.traceDir)?.trim();
      Object.assign(nextOncall, normalizeTraceGroupSettings(prior));
      const scopeResult = applyTraceScopePatch(nextOncall, prior, {
        traceScope,
        traceIncludePrivate,
        requireRegexIfGroupScope: Boolean(nextTraceDir && mode === 'oncall' && traceDir !== undefined),
      });
      if (!scopeResult.ok) {
        rejectReason = scopeResult.error;
        return {
          write: false,
          result: { nextOncall, nextWorkingDir, nextAutoWorktreeNotify, nextAutoWorktreeFailClosed, removedAutoboundChats },
        };
      }
      if (nextTraceDir) nextOncall.traceDir = nextTraceDir;
      if (nextTraceDir && nextTraceDir === prior?.traceDir && prior.traceRetentionDays) nextOncall.traceRetentionDays = prior.traceRetentionDays;
      // Explicit Dashboard value wins; an omitted value (older callers) keeps the
      // saved preference so round-trips and mode switches never drop the capture.
      const nextTraceBytedcli = traceBytedcli === undefined
        ? prior?.traceBytedcli === true
        : traceBytedcli === true;
      if (nextTraceBytedcli) nextOncall.traceBytedcli = true;
      const followup = normalizeTraceFollowup(prior?.traceThreadFollowup);
      if (followup) nextOncall.traceThreadFollowup = followup;
      const chatFollowup = normalizeTraceFollowup(prior?.traceChatFollowup);
      if (chatFollowup) nextOncall.traceChatFollowup = chatFollowup;

      const autobound: string[] = Array.isArray(entry.defaultOncallAutoboundChats)
        ? entry.defaultOncallAutoboundChats : [];
      removedAutoboundChats = [];
      if (mode !== 'oncall' && prior?.enabled === true && autobound.length > 0) {
        const cur: OncallChat[] = Array.isArray(entry.oncallChats) ? entry.oncallChats : [];
        const kept: OncallChat[] = [];
        for (const c of cur) {
          if (c && autobound.includes(c.chatId) && c.workingDir === prior.workingDir) {
            removedAutoboundChats.push(c.chatId);
          } else {
            kept.push(c);
          }
        }
        entry.oncallChats = kept;
      }

      entry.defaultOncall = nextOncall;
      if (nextWorkingDir === null) delete entry.defaultWorkingDir;
      else entry.defaultWorkingDir = nextWorkingDir;
      if (nextAutoWorktree) entry.defaultWorkingDirAutoWorktree = true;
      else delete entry.defaultWorkingDirAutoWorktree;
      if (autoWorktreeNotify === false) entry.defaultWorkingDirAutoWorktreeNotify = false;
      else if (autoWorktreeNotify === true) delete entry.defaultWorkingDirAutoWorktreeNotify;
      nextAutoWorktreeNotify = entry.defaultWorkingDirAutoWorktreeNotify !== false;
      if (autoWorktreeFailClosed === true) entry.defaultWorkingDirAutoWorktreeFailClosed = true;
      else if (autoWorktreeFailClosed === false) delete entry.defaultWorkingDirAutoWorktreeFailClosed;
      nextAutoWorktreeFailClosed = entry.defaultWorkingDirAutoWorktreeFailClosed === true;
      // Omitted keeps the stored value (agent-profile sync / older clients).
      // Explicit false deletes the sparse key, matching card-prefs/bot-config.
      if (topicStartConfirm === true) entry.topicStartConfirm = true;
      else if (topicStartConfirm === false) delete entry.topicStartConfirm;
      nextTopicStartConfirm = entry.topicStartConfirm === true;
      return { write: true, result: { nextOncall, nextWorkingDir, nextAutoWorktreeNotify, nextAutoWorktreeFailClosed, removedAutoboundChats } };
    }, {
      onCommitted: () => {
        bot.config.defaultOncall = nextOncall!;
        bot.config.defaultWorkingDir = nextWorkingDir ?? undefined;
        bot.config.defaultWorkingDirAutoWorktree = nextAutoWorktree || undefined;
        bot.config.defaultWorkingDirAutoWorktreeNotify = nextAutoWorktreeNotify ? undefined : false;
        bot.config.defaultWorkingDirAutoWorktreeFailClosed = nextAutoWorktreeFailClosed || undefined;
        // Publish in commit order through the current registry object; an
        // omitted field must leave the existing in-memory value untouched.
        if (topicStartConfirm !== undefined) {
          getBot(larkAppId).config.topicStartConfirm = nextTopicStartConfirm || undefined;
        }
        if (removedAutoboundChats.length > 0 && bot.config.oncallChats) {
          bot.config.oncallChats = bot.config.oncallChats.filter(
            c => !removedAutoboundChats.includes(c.chatId),
          );
        }
      },
    });
    if (rejectReason) return { ok: false, reason: rejectReason };
    if (!r.ok) return { ok: false, reason: r.reason };
    logger.info(
      `[oncall:${larkAppId}] working-dir mode=${mode} ` +
      `(defaultWorkingDir=${nextWorkingDir ?? '∅'}, autoWorktree=${nextAutoWorktree}, autoWorktreeNotify=${r.result.nextAutoWorktreeNotify}, ` +
      `oncall.enabled=${nextOncall!.enabled}, oncall.dir=${nextOncall!.workingDir || '∅'}` +
      (removedAutoboundChats.length > 0
        ? `, released autobound chats=[${removedAutoboundChats.join(', ')}]`
        : ''),
    );
    return { ok: true, defaultOncall: nextOncall!, defaultWorkingDir: nextWorkingDir, defaultWorkingDirAutoWorktree: nextAutoWorktree, defaultWorkingDirAutoWorktreeNotify: r.result.nextAutoWorktreeNotify, defaultWorkingDirAutoWorktreeFailClosed: r.result.nextAutoWorktreeFailClosed, topicStartConfirm: nextTopicStartConfirm === true };
  });
}

/**
 * Auto-bind a chat as part of the defaultOncall flow. Atomically:
 *   1. RE-CHECK tombstone + existing binding against the freshest on-disk
 *      snapshot. The daemon's fast-path tombstone check is informational —
 *      if a concurrent `unbindOncall` wrote a tombstone between then and
 *      now, the lock-internal view sees it and we skip.
 *   2. Upsert the oncallChats entry (same shape as manual bindOncall).
 *   3. Append chatId to defaultOncallAutoboundChats (idempotent).
 *
 * Returns `skipped: 'tombstoned'` when the lock-internal tombstone check
 * trips, `skipped: 'already_bound'` when another writer (manual bind by
 * the user, or a sibling daemon) bound the chat between the fast-path read
 * and the lock acquisition. Neither is an error.
 */
export async function autoBindOncallFromDefault(
  larkAppId: string,
  chatId: string,
  workingDir: string,
): Promise<
  | { ok: true; entry: OncallChat; created: boolean; skipped?: undefined }
  | { ok: true; skipped: 'tombstoned' | 'already_bound'; entry?: undefined; created?: undefined }
  | { ok: false; reason: string }
> {
  let bot;
  try { bot = getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }
  const next: OncallChat = { chatId, workingDir };

  type Result =
    | { kind: 'bound'; created: boolean }
    | { kind: 'skipped'; reason: 'tombstoned' | 'already_bound' };

  let committedChats: OncallChat[] = [];
  let committedTombstones: string[] = [];

  const r = await rmwBotEntry<Result>(larkAppId, (entry) => {
    // Authoritative re-check #1: tombstone wins. If a concurrent unbind or
    // earlier autoBind wrote one, the user has effectively opted out — never
    // overwrite that decision from the auto-bind path.
    const tomb: string[] = Array.isArray(entry.defaultOncallAutoboundChats)
      ? entry.defaultOncallAutoboundChats : [];
    if (tomb.includes(chatId)) {
      return { write: false, result: { kind: 'skipped', reason: 'tombstoned' } };
    }
    // Authoritative re-check #2: existing binding wins. Could be from
    // a sibling daemon, a manual /oncall bind, or a dashboard PUT racing
    // with us. We never overwrite an existing binding with the default —
    // the user's explicit choice (or a sibling's earlier auto-bind to its
    // own default) is authoritative.
    const cur: any[] = Array.isArray(entry.oncallChats) ? entry.oncallChats : [];
    if (cur.some(c => c?.chatId === chatId)) {
      return { write: false, result: { kind: 'skipped', reason: 'already_bound' } };
    }

    cur.push(next);
    entry.oncallChats = cur;
    tomb.push(chatId);
    entry.defaultOncallAutoboundChats = tomb;
    committedChats = cur.map((c: OncallChat) => ({ ...c }));
    committedTombstones = [...tomb];
    return { write: true, result: { kind: 'bound', created: true } };
  }, {
    onCommitted: () => {
      // Publish committed auto-bind + tombstone immediately after rename (#5831).
      publishCommittedOncallLists(bot, larkAppId, committedChats, committedTombstones);
    },
  });
  if (!r.ok) return { ok: false, reason: r.reason };

  if (r.result.kind === 'skipped') {
    return { ok: true, skipped: r.result.reason };
  }

  logger.info(`[oncall:${larkAppId}] auto-bind (default) chat=${chatId} dir=${workingDir}`);
  return { ok: true, entry: next, created: r.result.created };
}

/**
 * 前置 auto-bind：dispatcher 在权限判断前调用，保证 oncall 群的首条 @bot 消息
 * 不被误判为"无权限"弹授权申请卡。
 *
 * 做了与 daemon 侧一致的快速短路：非群聊 / defaultOncall 未开 / 已在 tombstone 列表
 * / chat 已有显式 oncall 绑定 → 立刻 return；否则调 autoBindOncallFromDefault
 * （内部会在锁内做权威二次校验）。idempotent，daemon spawn 路径二次调用安全。
 */
export async function ensureDefaultOncallBound(
  larkAppId: string,
  chatId: string,
  chatType: 'group' | 'p2p',
): Promise<OncallChat | undefined> {
  if (chatType !== 'group') return undefined;
  let bot;
  try { bot = getBot(larkAppId); } catch { return undefined; }
  const def = bot.config.defaultOncall;
  if (!def?.enabled || !def.workingDir) return undefined;
  // fast-path: tombstone 或已显式绑定 —— 跳过磁盘写
  if ((bot.config.defaultOncallAutoboundChats ?? []).includes(chatId)) return undefined;
  if (bot.config.oncallChats?.some(c => c.chatId === chatId)) return undefined;
  const resolved = expandHomePath(def.workingDir);
  let isDir = false;
  try { isDir = statSync(resolved).isDirectory(); } catch { /* not a dir */ }
  if (!isDir) {
    logger.warn(`[oncall:${larkAppId}] defaultOncall workingDir invalid (${resolved}); skipping auto-bind chat=${chatId}`);
    return undefined;
  }
  const r = await autoBindOncallFromDefault(larkAppId, chatId, def.workingDir);
  if (!r.ok || r.skipped) return undefined;
  return r.entry;
}

// Test helper — read raw bots.json synchronously. Not for production use.
export function _readRawConfigSyncForTesting(path: string): any[] {
  return JSON.parse(readFileSync(path, 'utf-8'));
}

export type OncallTraceSettingsCoordinator = <T>(
  appId: string,
  proceed: () => Promise<T>,
) => Promise<T>;

const oncallTraceSettingsCoordinators = new Set<OncallTraceSettingsCoordinator>();

/**
 * Registers an optional around-coordinator for `setOncallTraceSettings()` so subsystems
 * like Bot Memory can abort in-flight compiles and hold the bot's wiki lock while trace
 * privacy/scope policies are updated through legacy Oncall endpoints.
 */
export function registerOncallTraceSettingsCoordinator(
  coordinator: OncallTraceSettingsCoordinator,
): () => void {
  oncallTraceSettingsCoordinators.add(coordinator);
  return () => {
    oncallTraceSettingsCoordinators.delete(coordinator);
  };
}

function runWithOncallTraceSettingsCoordinators<T>(
  appId: string,
  executeWrite: () => Promise<T>,
): Promise<T> {
  const coordinators = [...oncallTraceSettingsCoordinators];
  const invoke = (idx: number): Promise<T> => {
    if (idx >= coordinators.length) return executeWrite();
    return coordinators[idx]!(appId, () => invoke(idx + 1));
  };
  return invoke(0);
}

/** Saving trace preferences must never advance the auto-bind cutoff. */
export async function setOncallTraceSettings(appId: string, traceDir: string, days: number, current: () => boolean,
  traceBytedcli?: boolean, traceThreadFollowup?: unknown, traceChatFollowup?: unknown,
  traceGroupNameRegex?: string, traceGroupNameRegexEnabled?: boolean,
  traceScope?: TraceScope, traceIncludePrivate?: boolean) {
  const bot = getBot(appId);
  traceDir = traceDir.trim();
  if (![0, 7, 30, 90].includes(days) || (!traceDir && days)) throw new Error('invalid_trace_retention');
  const typeError = validateTraceScopePatchTypes({
    traceScope,
    traceIncludePrivate,
    traceGroupNameRegex,
    traceGroupNameRegexEnabled,
  });
  if (typeError) throw new Error(typeError);
  const check = () => { if (!current()) throw new Error('owner_required'); };

  const executeWrite = async (): Promise<BotDefaultOncall> => {
    let next: BotDefaultOncall;
    const result = await rmwBotEntry(appId, entry => {
      check();
      const prior: BotDefaultOncall | undefined = entry.defaultOncall;
      const workingDir = typeof prior?.workingDir === 'string' ? prior.workingDir : '';
      next = {
        ...prior, enabled: prior?.enabled === true && !!workingDir, workingDir,
        since: prior ? prior.since ?? 0 : Date.now(),
      };
      const scopeResult = applyTraceScopePatch(next, prior, {
        traceScope,
        traceIncludePrivate,
        traceGroupNameRegex,
        traceGroupNameRegexEnabled,
        requireRegexIfGroupScope: Boolean(traceDir),
        rejectUnrepairedInvalidPrior: Boolean(traceDir),
      });
      if (!scopeResult.ok) throw new Error(scopeResult.error);
      const followup = traceThreadFollowup === undefined
        ? normalizeTraceFollowup(next.traceThreadFollowup) : parseTraceFollowup(traceThreadFollowup);
      if (followup) next.traceThreadFollowup = followup;
      else delete next.traceThreadFollowup;
      const chatFollowup = traceChatFollowup === undefined
        ? normalizeTraceFollowup(next.traceChatFollowup) : parseTraceFollowup(traceChatFollowup, 'chat');
      if (chatFollowup) next.traceChatFollowup = chatFollowup;
      else delete next.traceChatFollowup;
      if (traceDir) next.traceDir = traceDir;
      else delete next.traceDir;
      if (traceBytedcli === true) next.traceBytedcli = true;
      else if (traceBytedcli === false) delete next.traceBytedcli;
      if (days) next.traceRetentionDays = days;
      else delete next.traceRetentionDays;
      entry.defaultOncall = next;
      return next;
    }, { beforeCommit: check, onCommitted: () => { bot.config.defaultOncall = next; } });
    if (!result.ok) throw new Error('configuration_changed');
    return result.result;
  };

  return runWithOncallTraceSettingsCoordinators(appId, executeWrite);
}

function promptSnapshot(appId: string, overrides?: Partial<TracePrompts>) {
  const prompts = { ...tracePromptDefaults, ...overrides };
  const revision = createHash('sha256').update(JSON.stringify([appId, prompts])).digest('hex');
  return { prompts, revision, defaults: tracePromptDefaults, command: traceCommandHelp };
}

export function getOncallTracePrompts(appId: string) {
  return promptSnapshot(appId, getBot(appId).config.oncallTracePrompts);
}

/** Independent of retention, directory and the new-group cutoff. Compare the
 * actual persisted generation while holding the same lock used for the write. */
export async function setOncallTracePrompts(appId: string, input: unknown, revision: unknown, current: () => boolean) {
  const overrides = tracePromptOverrides(input, true);
  const bot = getBot(appId);
  const check = () => {
    if (!current()) throw new Error('owner_required');
    if (getBot(appId) !== bot) throw new Error('configuration_changed');
  };
  const result = await rmwBotEntry(appId, entry => {
    check();
    if (entry.defaultOncall?.enabled !== true || !entry.defaultOncall.traceDir) throw new Error('oncall_required');
    const prior = promptSnapshot(appId, tracePromptOverrides(entry.oncallTracePrompts));
    if (revision !== prior.revision) throw new Error('configuration_changed');
    if (overrides) entry.oncallTracePrompts = overrides;
    else delete entry.oncallTracePrompts;
    return promptSnapshot(appId, overrides);
  }, { beforeCommit: check, onCommitted: () => { bot.config.oncallTracePrompts = overrides; } });
  if (!result.ok) throw new Error('configuration_changed');
  return result.result;
}
