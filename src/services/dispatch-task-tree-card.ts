/**
 * Keeps one task-tree card per orchestrating session up to date: the first
 * refresh after a dispatch posts it into the orchestrator's own topic; every
 * later refresh (acceptance, a child's report, a manual `botmux dispatch tree`)
 * patches that same message.
 *
 * Card ids, thread ids and the requirement link live in
 * `<dataDir>/dispatch-task-tree-cards.json`, keyed by the orchestrating session.
 * Refreshes for one session run one at a time so two concurrent first refreshes
 * cannot post two cards.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { updateDispatchRegistry, type DispatchRegistry } from '../core/dispatch-registry.js';
import {
  buildDispatchTaskTree, dispatchTaskTreeDigest, renderDispatchTaskTreeCard, renderDispatchTaskTreeText,
  TASK_TREE_CARD_STALE_MS, type TaskTree, type TaskTreeSessionRow,
} from '../core/dispatch-task-tree.js';
import { deriveSessionTaskStatus } from '../core/session-task-status.js';
import type { Brand } from '../im/lark/lark-hosts.js';
import { MessageUpdateExpiredError, MessageWithdrawnError } from '../im/lark/client.js';
import { TopicSendError } from '../cli/topic-send-guard.js';

export const DISPATCH_TASK_TREE_CARDS_FILE = 'dispatch-task-tree-cards.json';

export interface TaskTreeRequirement { id?: string; url?: string }

interface CardRecord {
  messageId?: string;
  larkAppId?: string;
  requirement?: TaskTreeRequirement;
  threadIds?: Record<string, string>;
  updatedAt?: string;
  lastDigest?: string;
  /** Last time a card was actually POSTed/PATCHed successfully. The liveness
   *  verify and stale-transition clocks read this, NOT `updatedAt`, which is
   *  also bumped by record-only writes (e.g. an equal-value requirement object
   *  rebuilt by the IPC layer on every CLI refresh). */
  lastRenderedAt?: string;
  /** Last successful replacement of a card known to be gone. Persisted so a
   *  daemon restart cannot bypass the per-orchestrator repost cooldown. */
  lastRepostAt?: string;
}

/** Requirement is a flat {id?, url?} value rebuilt as a fresh object on every
 *  IPC/CLI call; identity comparison would treat equal values as a change and
 *  trigger a record write (and an `updatedAt` bump) on every refresh. */
function sameTaskTreeRequirement(
  a: TaskTreeRequirement | undefined,
  b: TaskTreeRequirement | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (a.id ?? '') === (b.id ?? '') && (a.url ?? '') === (b.url ?? '');
}

export interface TaskTreeOrchestrator {
  sessionId: string;
  larkAppId: string;
  chatId: string;
  /** Topic root for a thread-scope session; absent for a chat-scope one. */
  rootMessageId?: string;
  title: string;
}

export interface DispatchTaskTreeCardDeps {
  /** Accepted as a getter so daemon wiring is not forced to read config at
   *  module-load time just by constructing this service. */
  dataDir: string | (() => string);
  /** Rows for the given dispatch roots only — a narrow indexed read, never a
   *  full cross-store snapshot (a report-driven refresh is a hot path). */
  listSessions(roots: ReadonlySet<string>): Iterable<TaskTreeSessionRow>;
  localAppIds(): ReadonlySet<string>;
  resolveThreadId(larkAppId: string, messageId: string): Promise<string | null>;
  /** Post the card into the orchestrator's topic (or chat); returns the message id. */
  post(orch: TaskTreeOrchestrator, cardJson: string): Promise<string>;
  update(larkAppId: string, messageId: string, cardJson: string): Promise<void>;
  /** True for an error meaning the card message is gone (withdrawn/deleted). */
  isMessageGone(error: unknown): boolean;
  brand(larkAppId: string): Brand;
  log(message: string): void;
  now?(): Date;
}

export interface TaskTreeRefreshResult {
  tree: TaskTree;
  text: string;
  messageId?: string;
  posted: boolean;
}

export interface TaskTreeReadResult {
  tree: TaskTree;
  text: string;
}

/** Missing file reads as empty. An unreadable one throws by default, so a
 *  refresh never posts a card it could not remember (that would repeat on every
 *  refresh); a read-only view tolerates it and shows the tree it can still
 *  build. */
function readJsonObject(path: string, tolerateErrors = false): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${path} is not a JSON object`);
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (tolerateErrors) return {};
    throw error;
  }
}

/** A topic whose thread id could not be resolved is retried after this long. */
export const THREAD_ID_RETRY_MS = 10 * 60_000;
/** Repeated discovery of a withdrawn/expired card must not flood the topic. */
export const TASK_TREE_CARD_REPOST_COOLDOWN_MS = 10 * 60_000;
/** An unchanged PATCH doubles as a bounded liveness check. Without it, digest
 *  suppression could never discover that a terminal card had been withdrawn. */
export const TASK_TREE_CARD_VERIFY_MS = 10 * 60_000;

/** The card can no longer be patched: withdrawn (a 'stop'-policy bot reports
 *  that as TOPIC_SEND_BLOCKED), or too old for Feishu to edit. Post a fresh one. */
export function isTaskTreeCardGone(error: unknown): boolean {
  return error instanceof MessageWithdrawnError || error instanceof MessageUpdateExpiredError
    || (error instanceof TopicSendError && error.code === 'TOPIC_SEND_BLOCKED');
}

interface LoadedTaskTree {
  tree: TaskTree;
  text: string;
  digest: string;
  record: CardRecord;
  requirement?: TaskTreeRequirement;
  requirementChanged: boolean;
  threadIds: Record<string, string>;
  threadsChanged: boolean;
  nowMs: number;
}

export function createDispatchTaskTreeCards(deps: DispatchTaskTreeCardDeps) {
  const resolveDataDir = () => (typeof deps.dataDir === 'function' ? deps.dataDir() : deps.dataDir);
  const chains = new Map<string, Promise<unknown>>();
  const threadMisses = new Map<string, number>();
  const lastRepostAt = new Map<string, number>();

  const writeRecord = (sessionId: string, patch: Partial<CardRecord>) =>
    updateDispatchRegistry(join(resolveDataDir(), DISPATCH_TASK_TREE_CARDS_FILE), (store: DispatchRegistry) => {
      const current = (store[sessionId] && typeof store[sessionId] === 'object' ? store[sessionId] : {}) as CardRecord;
      store[sessionId] = { ...current, ...patch };
    });

  /** The one read path shared by refresh and the read-only JSON view: registry,
   *  cached card record, thread ids, then the tree. It performs no card write;
   *  `refreshNow` layers posting/patching on top. */
  async function loadTree(
    orch: TaskTreeOrchestrator,
    opts: { requirement?: TaskTreeRequirement },
    tolerateCardStoreErrors = false,
  ): Promise<LoadedTaskTree> {
    const dataDir = resolveDataDir();
    const cardsPath = join(dataDir, DISPATCH_TASK_TREE_CARDS_FILE);
    const registryPath = join(dataDir, 'orchestrate-dispatch.json');
    const record = (readJsonObject(cardsPath, tolerateCardStoreErrors)[orch.sessionId] ?? {}) as CardRecord;
    const requirement = opts.requirement && (opts.requirement.id || opts.requirement.url)
      ? opts.requirement : record.requirement;
    // Value comparison: the IPC/CLI layer rebuilds the requirement object on
    // every call, so identity comparison would flag equal values as a change.
    const requirementChanged = !sameTaskTreeRequirement(requirement, record.requirement);
    const registry = readJsonObject(registryPath) as DispatchRegistry;
    const threadIds = { ...(record.threadIds ?? {}) };
    let threadsChanged = false;
    const nowMs = (deps.now?.() ?? new Date()).getTime();
    // Every dispatch root owned by this orchestrating session. The session
    // lookup is narrowed to exactly these roots so a refresh never scans all
    // stores' full session tables on the report hot path.
    const orchRoots = new Set(Object.entries(registry)
      .filter(([, raw]) => !!raw && typeof raw === 'object' && !Array.isArray(raw)
        && (raw as Record<string, unknown>).orchSessionId === orch.sessionId)
      .map(([root]) => root));
    const unresolved = [...orchRoots].filter(root => {
      if (threadIds[root]) return false;
      const entry = registry[root] as Record<string, unknown> | null;
      // A seed that never went out has no topic to link to.
      if (entry?.transportState === 'failed') return false;
      const missedAt = threadMisses.get(root);
      return missedAt === undefined || nowMs - missedAt >= THREAD_ID_RETRY_MS;
    });
    // The seed is sent by the orchestrating bot, so its app can read it.
    const resolved = await Promise.all(unresolved.map(root => deps.resolveThreadId(orch.larkAppId, root).catch(() => null)));
    unresolved.forEach((root, i) => {
      const threadId = resolved[i];
      if (threadId) { threadIds[root] = threadId; threadMisses.delete(root); threadsChanged = true; }
      else threadMisses.set(root, nowMs);
    });
    const tree = buildDispatchTaskTree({
      registry, orchSessionId: orch.sessionId, title: orch.title,
      ...(requirement ? { requirement } : {}),
      sessions: deps.listSessions(orchRoots), localAppIds: deps.localAppIds(), threadIds,
      deriveStatus: deriveSessionTaskStatus,
      now: nowMs,
    });
    return {
      tree,
      text: renderDispatchTaskTreeText(tree),
      digest: dispatchTaskTreeDigest(tree),
      record,
      ...(requirement ? { requirement } : {}),
      requirementChanged,
      threadIds,
      threadsChanged,
      nowMs,
    };
  }

  async function refreshNow(orch: TaskTreeOrchestrator, opts: {
    requirement?: TaskTreeRequirement;
    /** Post a card when none exists yet. Off for a report that arrives with no card. */
    allowPost?: boolean;
  }): Promise<TaskTreeRefreshResult> {
    const { tree, text, digest, record, requirement, requirementChanged, threadIds, threadsChanged, nowMs } = await loadTree(orch, opts);
    const cardJson = JSON.stringify(renderDispatchTaskTreeCard(tree, {
      brand: deps.brand(orch.larkAppId), now: new Date(nowMs),
    }));
    let messageId = record.larkAppId === orch.larkAppId ? record.messageId : undefined;
    const hadCard = Boolean(messageId);
    // Render clock: only a successful POST/PATCH advances `lastRenderedAt`.
    // Fall back to `updatedAt` for records written before this field existed.
    const lastRenderedMs = Date.parse(record.lastRenderedAt ?? record.updatedAt ?? '');
    // Time-derived stale text needs one update at the transition, even when the
    // tree itself is unchanged. The last successful render tells us it was not
    // stale then; subsequent identical refreshes remain digest-suppressed.
    const staleTransition = Number.isFinite(lastRenderedMs) && tree.nodes.some(node => {
      if (node.state === 'done' || node.state === 'closed') return false;
      const updatedMs = Date.parse(node.updatedAt ?? '');
      return Number.isFinite(updatedMs) && nowMs - updatedMs > TASK_TREE_CARD_STALE_MS
        && lastRenderedMs - updatedMs <= TASK_TREE_CARD_STALE_MS;
    });
    const verificationDue = !Number.isFinite(lastRenderedMs)
      || nowMs - lastRenderedMs >= TASK_TREE_CARD_VERIFY_MS;
    let cardGone = false;
    let updated = false;
    let posted = false;
    if (messageId && (threadsChanged || digest !== record.lastDigest || staleTransition || verificationDue)) {
      try {
        await deps.update(orch.larkAppId, messageId, cardJson);
        updated = true;
      } catch (error) {
        if (!deps.isMessageGone(error)) throw error;
        deps.log(`[task-tree:${orch.sessionId.slice(0, 8)}] card ${messageId} is gone; replacement is attempted unless the repost cooldown is active`);
        messageId = undefined;
        cardGone = true;
      }
    }
    const persistedRepostMs = Date.parse(record.lastRepostAt ?? '');
    const previousRepostAt = Math.max(
      lastRepostAt.get(orch.sessionId) ?? 0,
      Number.isFinite(persistedRepostMs) ? persistedRepostMs : 0,
    );
    const repostCoolingDown = hadCard && cardGone && previousRepostAt > 0
      && nowMs - previousRepostAt < TASK_TREE_CARD_REPOST_COOLDOWN_MS;
    // allowPost:false suppresses only the first card. Once a known card is gone,
    // refusing to replace it would leave every report-driven refresh stuck forever.
    if (!messageId && tree.nodes.length > 0 && ((opts.allowPost ?? true) || cardGone) && !repostCoolingDown) {
      messageId = await deps.post(orch, cardJson);
      posted = true;
      if (cardGone) lastRepostAt.set(orch.sessionId, nowMs);
    }
    if (posted || updated || threadsChanged || requirementChanged) {
      const renderedAt = new Date(nowMs).toISOString();
      const patch = {
        ...(messageId ? { messageId, larkAppId: orch.larkAppId } : {}),
        ...(requirement ? { requirement } : {}),
        ...((posted || updated) && messageId ? { lastDigest: digest, lastRenderedAt: renderedAt } : {}),
        ...(posted && cardGone ? { lastRepostAt: renderedAt } : {}),
        threadIds,
        updatedAt: renderedAt,
      };
      // Losing a just-posted card id means the next refresh posts another card.
      await writeRecord(orch.sessionId, patch).catch(async (error) => {
        if (!posted) throw error;
        await writeRecord(orch.sessionId, patch).catch((retryError) => {
          deps.log(`[task-tree:${orch.sessionId.slice(0, 8)}] posted card ${messageId} but could not save it: ${retryError instanceof Error ? retryError.message : String(retryError)}`);
          throw retryError;
        });
      });
    }
    return { tree, text, ...(messageId ? { messageId } : {}), posted };
  }

  /** Read-only view for `botmux dispatch tree --json`: the same tree a refresh
   *  would build, but it never posts/patches a card or writes the card record,
   *  and a missing/corrupt card store degrades to an empty record instead of
   *  failing the view. */
  async function readNow(orch: TaskTreeOrchestrator, opts: {
    requirement?: TaskTreeRequirement;
  }): Promise<TaskTreeReadResult> {
    const { tree, text } = await loadTree(orch, opts, true);
    return { tree, text };
  }

  return {
    refresh(orch: TaskTreeOrchestrator, opts: { requirement?: TaskTreeRequirement; allowPost?: boolean } = {}) {
      const previous = chains.get(orch.sessionId) ?? Promise.resolve();
      const next = previous.catch(() => undefined).then(() => refreshNow(orch, opts));
      chains.set(orch.sessionId, next);
      void next.finally(() => { if (chains.get(orch.sessionId) === next) chains.delete(orch.sessionId); }).catch(() => undefined);
      return next;
    },
    read(orch: TaskTreeOrchestrator, opts: { requirement?: TaskTreeRequirement } = {}) {
      return readNow(orch, opts);
    },
  };
}

export type DispatchTaskTreeCards = ReturnType<typeof createDispatchTaskTreeCards>;
