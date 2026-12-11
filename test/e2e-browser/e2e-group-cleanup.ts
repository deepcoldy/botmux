/** Safe, idempotent cleanup of the temporary groups created by DM group mode. */
import type { ChatBrief } from '../../src/services/groups-store.js';

export const E2E_SESSION_GROUP_PREFIX = 'e2e-sg-';
export const EXPIRED_E2E_GROUP_AGE_MS = 2 * 60 * 60 * 1000;

export interface E2EGroupCleanupDeps {
  listChats(larkAppId: string): Promise<ChatBrief[]>;
  disbandChat(larkAppId: string, chatId: string): Promise<{ ok: true } | { ok: false; error: string }>;
  leaveChat(larkAppId: string, chatId: string): Promise<{ ok: true } | { ok: false; error: string }>;
  now(): number;
}

export interface E2EGroupCleanupOptions {
  /** Default: two hours. Zero is used for the exact group a case just created. */
  olderThanMs?: number;
  /** Restrict cleanup to one case's full generated group name. */
  exactName?: string;
  /** Bound the whole sweep; remaining old groups are retried by the next run. */
  maxDurationMs?: number;
}

export interface E2EGroupCleanupReport {
  scanned: number;
  matched: number;
  disbanded: number;
  left: number;
  failed: number;
  remaining: number;
  /** A partial listing can never prove that an exact current group is absent. */
  listFailures: number;
  errors: string[];
}

/** The generated name carries creation time; Lark's chat list has no create_time. */
export function e2eSessionGroupCreatedAt(name: string | undefined): number | null {
  const match = /^e2e-sg-(\d{13})$/.exec(name ?? '');
  if (!match) return null;
  const createdAt = Number(match[1]);
  return Number.isSafeInteger(createdAt) ? createdAt : null;
}

export function shouldCleanupE2ESessionGroup(
  chat: Pick<ChatBrief, 'name'>,
  now: number,
  opts: E2EGroupCleanupOptions = {},
): boolean {
  if (opts.exactName !== undefined && chat.name !== opts.exactName) return false;
  const createdAt = e2eSessionGroupCreatedAt(chat.name);
  if (createdAt === null) return false;
  return now - createdAt >= (opts.olderThanMs ?? EXPIRED_E2E_GROUP_AGE_MS);
}

/**
 * The runner and the Midscene child process only parse bots.json; unlike the
 * daemon they never register bots in the registry. groups-store resolves its
 * Lark client through getBot(), so without registration every real listing
 * fails with "Bot not registered" and the exact-cleanup proof always errors.
 * Register just the apps this sweep was asked about (registerBot upserts and
 * builds clients without opening the WebSocket, so it is safe in a test process).
 */
export async function registerCleanupBots(larkAppIds: readonly string[]): Promise<void> {
  let registry: typeof import('../../src/bot-registry.js');
  try {
    registry = await import('../../src/bot-registry.js');
  } catch {
    return;
  }
  const wanted = new Set(larkAppIds);
  let configs: ReturnType<typeof registry.loadBotConfigs>;
  try {
    configs = registry.loadBotConfigs();
  } catch {
    // Unreadable config: each per-bot call below surfaces the failure as a
    // listFailure instead of aborting the whole sweep.
    return;
  }
  for (const cfg of configs) {
    if (!wanted.has(cfg.larkAppId)) continue;
    try {
      registry.registerBot(cfg);
    } catch (error) {
      // A malformed config must not skip the other bots. The matching list call
      // then fails as a listFailure, but log the registration cause too.
      console.warn(`[e2e-cleanup] registerBot failed for ${cfg.larkAppId}: ${(error as Error).message}`);
    }
  }
}

export async function defaultDeps(larkAppIds: readonly string[]): Promise<E2EGroupCleanupDeps> {
  await registerCleanupBots(larkAppIds);
  const groups = await import('../../src/services/groups-store.js');
  return {
    listChats: groups.listChats,
    disbandChat: groups.disbandChat,
    leaveChat: groups.leaveChat,
    now: Date.now,
  };
}

async function bounded<T>(run: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  try {
    return await Promise.race([run, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Match a Lark business code as a standalone number, never as a substring of
 *  a larger code (the bare /232009/ would also hit 2320090 or 1232009). */
function hasLarkCode(error: string, code: number): boolean {
  return new RegExp(`(?:^|[^0-9])${code}(?![0-9])`).test(error);
}

function disbandAlreadyGone(error: string): boolean {
  return hasLarkCode(error, 232009) || /dissolved|disbanded|群已解散/i.test(error);
}

function leaveAlreadyGone(error: string): boolean {
  return disbandAlreadyGone(error) || hasLarkCode(error, 230002) || /not in (?:the )?chat|不在群/i.test(error);
}

/**
 * Clean only bot-visible, normal groups whose exact generated name proves both
 * their E2E origin and age. All bots are tried as disbanders before any leaves,
 * so a non-owner never detaches itself before the actual owner gets a chance.
 */
export async function cleanupE2ESessionGroups(
  larkAppIds: readonly string[],
  opts: E2EGroupCleanupOptions = {},
  injectedDeps?: E2EGroupCleanupDeps,
): Promise<E2EGroupCleanupReport> {
  const appIds = [...new Set(larkAppIds.filter((id) => typeof id === 'string' && id.trim()))];
  const deps = injectedDeps ?? await defaultDeps(appIds);
  const report: E2EGroupCleanupReport = {
    scanned: 0, matched: 0, disbanded: 0, left: 0, failed: 0, remaining: 0, listFailures: 0, errors: [],
  };
  const startedAt = deps.now();
  const maxDurationMs = opts.maxDurationMs ?? 120_000;
  const expired = () => deps.now() - startedAt >= maxDurationMs;
  const note = (message: string) => {
    if (report.errors.length < 20) report.errors.push(message);
  };
  const listings = await Promise.all(appIds.map(async (larkAppId) => {
    try {
      const chats = await bounded(Promise.resolve(deps.listChats(larkAppId)), 20_000, `list chats for ${larkAppId}`);
      report.scanned += chats.length;
      return { larkAppId, chats };
    } catch (error) {
      report.listFailures += 1;
      note(`list ${larkAppId}: ${(error as Error).message}`);
      return { larkAppId, chats: [] as ChatBrief[] };
    }
  }));

  const targets = new Map<string, { name: string; appIds: string[] }>();
  for (const { larkAppId, chats } of listings) {
    for (const chat of chats) {
      if (!shouldCleanupE2ESessionGroup(chat, deps.now(), opts)) continue;
      const target = targets.get(chat.chatId) ?? { name: chat.name!, appIds: [] };
      if (!target.appIds.includes(larkAppId)) target.appIds.push(larkAppId);
      targets.set(chat.chatId, target);
    }
  }
  report.matched = targets.size;

  for (const [chatId, target] of targets) {
    if (expired()) {
      report.remaining += 1;
      continue;
    }
    let cleaned = false;
    let operationalFailure = false;
    for (const larkAppId of target.appIds) {
      if (expired()) break;
      try {
        const result = await bounded(
          Promise.resolve(deps.disbandChat(larkAppId, chatId)), 15_000, `disband ${chatId}`,
        );
        if (result.ok || disbandAlreadyGone(result.error)) {
          report.disbanded += 1;
          cleaned = true;
          break;
        }
        operationalFailure = true;
        note(`disband ${chatId} (${target.name}): ${result.error}`);
      } catch (error) {
        operationalFailure = true;
        note(`disband ${chatId} (${target.name}): ${(error as Error).message}`);
      }
    }
    if (cleaned) continue;
    if (expired()) {
      report.remaining += 1;
      continue;
    }

    let detached = false;
    for (const larkAppId of target.appIds) {
      if (expired()) break;
      try {
        const result = await bounded(
          Promise.resolve(deps.leaveChat(larkAppId, chatId)), 15_000, `leave ${chatId}`,
        );
        if (result.ok || leaveAlreadyGone(result.error)) detached = true;
        else {
          operationalFailure = true;
          note(`leave ${chatId} (${target.name}): ${result.error}`);
        }
      } catch (error) {
        operationalFailure = true;
        note(`leave ${chatId} (${target.name}): ${(error as Error).message}`);
      }
    }
    if (detached) report.left += 1;
    else if (expired()) report.remaining += 1;
    else if (operationalFailure) report.failed += 1;
  }
  return report;
}

/** A case-owned group is clean only when every match was disbanded/confirmed gone. */
export function exactE2ESessionGroupCleanupError(
  report: Pick<E2EGroupCleanupReport, 'matched' | 'disbanded' | 'left' | 'remaining' | 'listFailures' | 'errors'>,
): string | null {
  if (report.listFailures > 0) {
    return `cannot prove the exact group is gone: ${report.listFailures} Bot listing(s) failed (${report.errors.join(' | ')})`;
  }
  if (report.remaining > 0) return `${report.remaining} matching group(s) remained past the cleanup deadline`;
  if (report.disbanded !== report.matched) {
    return `matched=${report.matched} disbanded=${report.disbanded} left=${report.left}; leaving does not dissolve the user's group`;
  }
  return null;
}

/**
 * Final teardown decision for one case-owned session group. The OpenAPI report
 * alone is not enough when the UI /dismiss already failed: a successful but
 * zero-match listing cannot prove the user's group was dissolved (the Bot may
 * simply not see a renamed/removed group). In that case preserve the UI error
 * instead of reporting a false success.
 */
export function resolveDismissSessionError(
  uiError: unknown,
  report: E2EGroupCleanupReport,
): Error | null {
  const cleanupError = exactE2ESessionGroupCleanupError(report);
  if (cleanupError) {
    return new Error(
      `Session group cleanup incomplete: ${cleanupError}; ` +
      `failed=${report.failed} remaining=${report.remaining}; ${report.errors.join(' | ')}`,
    );
  }
  if (uiError && report.disbanded === 0) {
    return uiError instanceof Error ? uiError : new Error(`UI /dismiss failed: ${String(uiError)}`);
  }
  return null;
}
