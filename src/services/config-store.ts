import { withManagedDirectoriesAsync } from './managed-directory-retention.js';
/**
 * 共享的 bots.json 读改写原语：跨进程文件锁 + 原子 rename。
 * oncall-store 与 grant-store 共用，保证对同一 bots.json 的并发写不丢更新。
 */
import { promises as fsp, renameSync } from 'node:fs';
import { getBot, getLoadedConfigPath } from '../bot-registry.js';
import { notifyAwaySummaryFocusRevoked } from './away-summary-focus-revocation.js';
import { canonicalSandboxWire, normalizeReplyCardRecapConfig, replyCardRecapTransitionMayRevoke } from './reply-card-recap-policy.js';
import { assertQuotaFallbackGraphAcyclic } from './quota-fallback.js';
import { withFileLock } from '../utils/file-lock.js';
import { assertCodexInstanceConfigWrite } from './codex-instance-config-guard.js';
import { assertChangedBotsCodexProfile } from './codex-profiles.js';
import {
  assertChangedBotConfigInvariants,
  botConfigInvariantError,
  type BotConfigInvariantContext,
} from './bot-config-invariants.js';
import { globalEnvLayer } from '../core/session-env.js';
import { readRawGlobalSessionEnv } from '../global-config.js';
import {
  assertDurableConfigMutationAllowed,
  runDurableConfigMutation,
} from './durable-config-mutation.js';
import { resolveDurableConfigMutationPath } from '../utils/durable-config-path.js';
export { botConfigInvariantError } from './bot-config-invariants.js';
export type { BotConfigInvariantError } from './bot-config-invariants.js';

export async function readRawConfig(path: string): Promise<any[]> {
  path = resolveDurableConfigMutationPath(path);
  const raw = JSON.parse(await fsp.readFile(path, 'utf-8'));
  if (!Array.isArray(raw)) throw new Error(`Config file is not a JSON array: ${path}`);
  return raw;
}

/**
 * Content gate every changed bots.json entry must pass before persistence.
 * Mirrors the codexProfile checks the daemon loader runs, so no write surface
 * (/config, config cards, setup/onboarding, rmwBotEntry callers) can persist a
 * profile combined with an unsupported launch — a combination that would make
 * parseBotConfigsFromText reject the WHOLE file on the next startup. Unchanged
 * legacy entries are skipped, like assertChangedBotConfigInvariants.
 */
export function assertNextBotsGenerationContent(previous: any[], next: any[]): void {
  assertChangedBotsCodexProfile(previous, next);
}

/** Read the global layer once so every changed-entry invariant sees one context. */
export function currentBotConfigInvariantContext(): BotConfigInvariantContext {
  return { globalSessionEnv: globalEnvLayer(readRawGlobalSessionEnv()) };
}

export async function writeRawConfigAtomic(
  path: string,
  raw: any[],
  onAfterRename?: () => void | Promise<void>,
  onBeforeRename?: () => void | Promise<void>,
  onBeforeRenameSync?: () => void,
  onCommitSync?: (commit: () => void) => void,
): Promise<void> {
  assertDurableConfigMutationAllowed('bots');
  path = resolveDurableConfigMutationPath(path);
  let previous: any[] = [];
  try { previous = await readRawConfig(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  assertCodexInstanceConfigWrite(previous, raw);
  assertChangedBotConfigInvariants(previous, raw, currentBotConfigInvariantContext());
  // Validate the complete next generation, not the currently loaded registry.
  // Callers invoke this while holding the cross-process lock.
  assertQuotaFallbackGraphAcyclic(raw);
  assertNextBotsGenerationContent(previous, raw);
  const tmp = path + '.tmp.' + process.pid;
  // bots.json 含 appSecret —— 临时文件即以 0o600 写入，rename 后保持私有权限。
  await withManagedDirectoriesAsync(raw, async () => {
    await fsp.writeFile(tmp, JSON.stringify(raw, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
    try {
      // A caller holding a logical generation can still abandon the commit after
      // the tmp write but before it becomes the visible bots.json generation.
      await onBeforeRename?.();
      const commit = () => {
        // The final logical guard and rename share one synchronous block.
        // An async rename would leave another event-loop turn for a stale
        // generation or audit correction to arrive before the actual commit.
        onBeforeRenameSync?.();
        renameSync(tmp, path);
      };
      if (onCommitSync) {
        // A specialized writer may hold additional evidence locks around BOTH
        // the logical guard and rename. The callback must stay synchronous.
        onCommitSync(commit);
      } else if (onBeforeRenameSync) {
        commit();
      } else {
        await fsp.rename(tmp, path);
      }
    } catch (error) {
      await fsp.unlink(tmp).catch(() => {});
      throw error;
    }
    await onAfterRename?.();
  }, undefined, path);
}

export function findEntryIndex(raw: any[], larkAppId: string): number {
  return raw.findIndex((e: any) => e?.larkAppId === larkAppId);
}

function publishReplyCardRecapCommit(previousRaw: any[], nextRaw: any[], larkAppId: string): void {
  const previousEntry = previousRaw.find(entry => entry?.larkAppId === larkAppId);
  const nextEntry = nextRaw.find(entry => entry?.larkAppId === larkAppId);
  const previous = normalizeReplyCardRecapConfig(previousEntry);
  const next = normalizeReplyCardRecapConfig(nextEntry);
  if (JSON.stringify(previous) === JSON.stringify(next)) return;

  // Publish EVERY committed policy direction (including OFF→ON) to the current
  // registry object before notification or later bookkeeping. A registry reload
  // may have replaced the caller's captured object, and post-rename failure must
  // not strand durable ON/OFF behind stale in-memory state.
  try {
    const cfg = getBot(larkAppId).config;
    if (nextEntry) {
      cfg.cliId = next.cliId as typeof cfg.cliId;
      cfg.sandbox = canonicalSandboxWire(next.sandbox) as typeof cfg.sandbox;
      cfg.readIsolation = next.readIsolation;
      cfg.credentialsSourceDir = next.credentialsSourceDir as typeof cfg.credentialsSourceDir;
    }
    cfg.replyCardRecap = next.replyCardRecap as typeof cfg.replyCardRecap;
  } catch { /* CLI process / unregistered bot */ }

  const transition = { previous, next };
  if (replyCardRecapTransitionMayRevoke(transition)) {
    notifyAwaySummaryFocusRevoked(larkAppId, transition);
  }
}

export function requireConfigPath(): string {
  const p = getLoadedConfigPath();
  if (!p) throw new Error('Bot config path unknown — cannot persist config changes');
  return resolveDurableConfigMutationPath(p);
}

/**
 * 在跨进程锁内对某个 bot 条目做 read-modify-write。`mutate` 拿到最新磁盘快照决定
 * 写什么；返回 `{ write:false }` 表示不写。沿用 oncall-store 原有语义。
 * `options.path` 给没加载过 bot registry 的调用方（如 CLI）显式指定 bots.json。
 * `options.onCommitted` 在 bots.json rename 成功后立即执行，早于 managed-directory
 * reservation release 与文件锁释放，供需要与磁盘代际严格有序的内存快照发布使用；
 * rename 失败的写入不会触发。
 * `options.beforeCommit` 在 tmp 写完、rename 前执行，供逻辑代际守卫中止过期写入。
 * `options.beforeRenameSync` 与 rename 在同一同步段执行，供依赖提交瞬间证据的调用方使用。
 * `options.commitSync` 可在该同步段外再持有其它证据锁；必须同步调用传入的 commit。
 */
export async function rmwBotEntry<T>(
  larkAppId: string,
  mutate: (entry: any, raw: any[]) => { write: boolean; result: T } | T | Promise<{ write: boolean; result: T } | T>,
  options: {
    path?: string;
    onCommitted?: () => void | Promise<void>;
    beforeCommit?: () => void | Promise<void>;
    beforeRenameSync?: () => void;
    commitSync?: (commit: () => void) => void;
  } = {},
): Promise<{ ok: true; result: T } | { ok: false; reason: string }> {
  const path = options.path ?? requireConfigPath();
  return runDurableConfigMutation({
    scope: 'bots',
    path,
    mutation: boundPath => withFileLock(boundPath, async () => {
      const raw = await readRawConfig(boundPath);
      const idx = findEntryIndex(raw, larkAppId);
      if (idx < 0) return { ok: false as const, reason: 'bot_not_in_config' };
      // mutate() edits `raw` in place; keep the on-disk generation for the
      // changed-entry diff the parser gate needs.
      const previousRaw: any[] = JSON.parse(JSON.stringify(raw));
      const entry = raw[idx];
      const out = await mutate(entry, raw);
      // Content gate only: a changed entry the loader would parse-reject is a
      // field-combination error (e.g. codexProfile + unsupported launch), so it
      // is surfaced as a structured { ok:false } like the invariant checks and
      // no tmp file is touched. Genuine persistence errors below (ENOSPC /
      // read-only fs / lock timeout) must still THROW: callers such as grant
      // revoke rely on the rejection for their error/rollback path.
      const changedEntryParseError = (): string | undefined => {
        try {
          assertNextBotsGenerationContent(previousRaw, raw);
          return undefined;
        } catch (error) {
          return (error as Error).message;
        }
      };
      const persist = async () => {
        const parseError = changedEntryParseError();
        if (parseError) return { ok: false as const, reason: parseError };
        await writeRawConfigAtomic(boundPath, raw, async () => {
          // Preserve the pre-existing live-revocation order while keeping both
          // post-rename effects inside the managed-directory reservation.
          publishReplyCardRecapCommit(previousRaw, raw, larkAppId);
          await options.onCommitted?.();
        }, options.beforeCommit, options.beforeRenameSync, options.commitSync);
        return { ok: true as const };
      };
      if (out && typeof out === 'object' && 'write' in (out as any)) {
        const wrap = out as { write: boolean; result: T };
        if (wrap.write) {
          const invariantError = botConfigInvariantError(entry, currentBotConfigInvariantContext());
          if (invariantError) return { ok: false as const, reason: invariantError };
          const w = await persist();
          if (!w.ok) return { ok: false as const, reason: w.reason };
        }
        return { ok: true as const, result: wrap.result };
      }
      const invariantError = botConfigInvariantError(entry, currentBotConfigInvariantContext());
      if (invariantError) return { ok: false as const, reason: invariantError };
      const w = await persist();
      if (!w.ok) return { ok: false as const, reason: w.reason };
      return { ok: true as const, result: out as T };
    }),
  });
}
