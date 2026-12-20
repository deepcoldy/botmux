/**
 * ask-persist-store — file-backed pending `botmux ask` state (injectable).
 *
 * Why this exists: the ask broker's pending registry is an in-memory Map, so a
 * daemon restart between "card posted" and "user clicked" loses the ask. The
 * user's later click then hits `stale` ("此 ask 已失效"), and the CLI hook that
 * was blocking on `/api/asks` has meanwhile dropped its connection and fallen
 * back to passthrough → the CLI renders its native picker with no way to deliver
 * the answer. (See the AskUserQuestion picker-desync investigation.)
 *
 * This module owns the durable projection of each pending ask under
 * `<storeDir>/<askKey>.json`. The broker persists on create, updates on card /
 * selection / terminal-answer change, and removes once the answer is CLAIMED by
 * the reconnecting hook. On boot the broker re-hydrates them as "dormant" asks
 * (card still live in Feishu, no waiter yet).
 *
 * DEPENDENCY INJECTION (codex P1-4): the store is created with an explicit
 * directory rather than reading `config.session.dataDir` at call time. Tests
 * inject a temp dir and delete only their own sentinel-guarded directory; the
 * broker never bulk-cleans a shared/global dataDir (a test helper doing that
 * could delete a LIVE pending ask). Production wires the real dir once at
 * daemon bootstrap.
 *
 * Design mirrors `workflows/v3/gate-wait-store.ts` (also "survive restart"):
 * atomic writes, fsync durability, a `list()` restore scan.
 *
 * IDENTITY (codex影响面纠正): `askKey` is supplied by the caller and is derived
 * from a per-invocation `requestId` (generated once by the hook, reused across
 * retries) + an `originKind` (hook-ask vs explicit `botmux ask buttons`). This
 * is a true invocation identity — unlike a questions hash it distinguishes two
 * concurrent same-question asks and two same-question invocations 24h apart, and
 * prevents an explicit ask from re-claiming a hook ask's card.
 */

import { logger } from '../utils/logger.js';
import {
  createHumanDecisionStore,
  humanDecisionDispatchUuidForKey,
  humanDecisionKeyFor,
} from './human-decision-store.js';
import { hasAskCardShell, type AskCardShell, type AskQuestion, type AskResult, type CreateAskInput } from './ask-types.js';

/** Sentinel file marking a directory as a botmux ask store. teardown/reset only
 *  ever touches a directory that contains this file — a guard against a missing
 *  temp override accidentally reaping a real data dir. */
export const ASK_STORE_SENTINEL = '.botmux-ask-store';

/** Schema versions this build can restore.
 * - 2: baseline ask record.
 * - 3: carries `AskQuestion.diff` (the `ask buttons --diff` patch preview).
 * A build older than the diff feature only accepts `v === 2` and reaps any other
 * record on restore, so stamping diff reviews at 3 makes a downgraded daemon
 * drop the record instead of reviving a control-bearing card that omits the
 * patch (which would let someone approve an unseen diff). Ordinary asks stay 2.
 * - 4: carries any `AskCardShell` field (title / template / bodyMarkdown / layout /
 *   timeoutDefaultKey), with or without a diff. A build that reads only 2 and 3
 *   would restore such a record without the caller's body and turn
 *   `timeoutDefaultKey` into a plain timeout, so it must reap the record instead.
 * - 5: dropdown form with name-based submit/cancel callbacks and a user cancellation outcome.
 *   Older builds must not resurrect a pending card whose controls they cannot handle. */
export type PersistedAskVersion = 2 | 3 | 4 | 5;
export const ASK_PERSIST_VERSION: PersistedAskVersion = 2;
export const ASK_PERSIST_VERSION_WITH_DIFF: PersistedAskVersion = 3;
export const ASK_PERSIST_VERSION_WITH_SHELL: PersistedAskVersion = 4;
const ASK_PERSIST_VERSION_WITH_DROPDOWN: PersistedAskVersion = 5;
const READABLE_ASK_PERSIST_VERSIONS: ReadonlySet<unknown> = new Set<PersistedAskVersion>([2, 3, 4, 5]);

export function askPersistVersionForQuestions(
  questions: ReadonlyArray<AskQuestion>,
  shell: AskCardShell = {},
): PersistedAskVersion {
  if (shell.layout === 'dropdown') return ASK_PERSIST_VERSION_WITH_DROPDOWN;
  if (hasAskCardShell(shell)) return ASK_PERSIST_VERSION_WITH_SHELL;
  return questions.some(q => q.diff !== undefined) ? ASK_PERSIST_VERSION_WITH_DIFF : ASK_PERSIST_VERSION;
}

/** Persisted shape — everything needed to re-hydrate a dormant ask, re-render or
 *  re-send its card, and hand off an answer that arrived before the hook
 *  reconnected. Excludes runtime-only fields (resolve fn, timers). The explicit card shell
 *  (`AskCardShell`) is kept so a restored card looks the same and a restored deadline still
 *  applies the caller's `timeoutDefaultKey`. */
export interface PersistedAsk extends AskCardShell {
  /** Schema version so a future field change can migrate/skip cleanly. */
  v: PersistedAskVersion;
  /** Stable cross-restart identity = `${originKind}.${requestId}` (see module doc). */
  askKey: string;
  /** Per-invocation id the hook generates once and reuses across retries. */
  requestId: string;
  /** Distinguishes a hook AskUserQuestion from an explicit `botmux ask buttons`
   *  so they can never re-claim each other's card. */
  originKind: string;
  /** Daemon-derived permission identity; false prevents restored ordinary
   *  allow/deny-shaped CoCo questions from becoming permission cards. */
  permissionRequest?: boolean;
  /** Random per-process askId assigned at first register; kept stable across
   *  restore/re-attach for logging + card action values. */
  askId: string;
  nonce: string;
  larkAppId: string;
  chatId: string;
  rootMessageId: string | null;
  /** Original question topic for chat-scope asks, retained so text replies stay isolated after restart. */
  cardRootMessageId?: string;
  /** Explicit persistence marker distinguishing records written with topic-isolated
   *  text routing from pre-upgrade v2 records whose card topic was never persisted.
   *  Rootless cross-principal choice cards retain an origin-scoped compatibility
   *  fallback even with this marker; ordinary asks remain strictly isolated. */
  topicIsolated?: true;
  sessionId: string;
  chatType?: 'group' | 'p2p';
  /** Optional app-scoped responder lock for host-owned approval asks. */
  answererOpenId?: string;
  /** Optional sanitized display label for `answererOpenId`, shown in unauthorized-click toasts. */
  answererLabel?: string;
  /** Whether free-text thread replies may settle this ask (defaults to true when omitted). */
  allowTextReply?: boolean;
  /** 显式 ask 要 @ 的人（daemon 已核实），跨重启保留以保证重发卡片仍带通知。 */
  mentionedOpenId?: string;
  deliveryTarget?: CreateAskInput['deliveryTarget'];
  questions: ReadonlyArray<AskQuestion>;
  customAnswers?: ReadonlyArray<string | null>;
  customRevision?: number;
  createdAt: number;
  /** Absolute epoch milliseconds; paired with timeoutMs=0 for no deadline. */
  deadlineAt: number;
  /** Original relative timeout. Host-owned asks defer this clock until the
   *  interaction card is confirmed delivered; ordinary CLI asks start it at
   *  registration as before. Optional for backward-compatible v2 records. */
  timeoutMs?: number;
  /** True only for daemon-hosted asks whose responder cannot act before the
   *  card exists. An undelivered record must not expire during restore. */
  timeoutStartsAfterDelivery?: boolean;
  /** Timestamp at which a deferred timeout was actually armed. */
  timeoutStartedAt?: number;
  /** Feishu message id of the posted card, once dispatch landed. Undefined means
   *  the card has NOT been confirmed sent — restore/re-attach must (idempotently,
   *  keyed by requestId) send it so the user always has exactly one live card. */
  cardMessageId?: string;
  cardDeliveredAt?: number;
  replyCardTarget?: CreateAskInput['replyCardTarget'];
  /** Accumulated per-question selections (checkbox state), so a restart mid-
   *  multi-select keeps the boxes the user already ticked. */
  selections: ReadonlyArray<ReadonlyArray<string>>;
  /** Durable handoff (codex P1-1): a terminal answer that arrived while the ask
   *  was dormant (user clicked before the hook reconnected). The record is NOT
   *  deleted on settle in that case — it is retained here until the reconnecting
   *  hook CLAIMS it, then removed. Absent while still awaiting a click. */
  answeredResult?: AskResult;
  /** epoch ms the answer was stashed. Bounds handoff retention so an answer that
   *  is never claimed (e.g. the CLI is gone for good) is eventually reaped
   *  instead of accumulating forever (codex P1-4). */
  answeredAt?: number;
}

/** How long an unclaimed answered-handoff record is kept before `list()` reaps
 *  it. Generous (a reconnecting hook claims within seconds of a restart) but
 *  bounded so a dead CLI's stash can't live forever. */
export const HANDOFF_RETENTION_MS = 24 * 60 * 60 * 1000; // 24h

/**
 * Build the stable identity key. Scoped to `larkAppId + sessionId + originKind +
 * requestId` so the key is NOT a bearer secret: a different bot/session reusing
 * the same requestId lands on a DIFFERENT key and can never reclaim another
 * session's ask (codex P1-3). The reattach path additionally verifies the full
 * immutable identity (chat/root/questions) before delivering.
 *
 * Canonical + INJECTIVE (codex P1-1): each segment is length-prefixed
 * (`<len>:<raw>`) and joined with `|`. Length-prefixing means no separator can
 * be forged from segment content and no two distinct tuples can alias — unlike
 * the previous delimiter-join-then-truncate, which collapsed production-length
 * keys (a 36-char app id + uuid session pushed the requestId past the 80-char
 * cut, so two different requestIds sharing an 80-char prefix produced ONE key).
 * The full string is retained (never truncated); the filesystem-length problem
 * is solved separately by hashing for the filename, not by cutting the key.
 */
export function askKeyFor(
  larkAppId: string,
  sessionId: string,
  originKind: string,
  requestId: string,
): string {
  return humanDecisionKeyFor(larkAppId, sessionId, originKind, requestId);
}

/** Feishu IM `uuid` dedupe token (≤50 chars) for one ask's card, derived from
 *  the FULL scoped ask key — NOT the bare requestId (codex P1-1) — plus the ask
 *  instance's askId. The askId is persisted, so every re-send of THIS ask (a
 *  bounded transient retry, or a re-send after restore) gets the same uuid and
 *  Feishu returns the original message_id. A different session reusing the same
 *  requestId gets a DIFFERENT uuid and so cannot alias the first session's card.
 *  A NEW ask instance under the same key (e.g. a hook that re-registers after
 *  its earlier ask was invalidated) also gets a different uuid: its buttons carry
 *  a new askId + nonce, so being deduped onto the old card would leave the user
 *  a card that can't be answered. `ask-` + 40 hex = 44 chars, under the cap. */
export function dispatchUuidForAsk(askKey: string, askId: string): string {
  return humanDecisionDispatchUuidForKey(`${askKey}|${askId}`, 'ask');
}

/** Whether a stored record carries a native gateway execution. No build writes
 * one any more (see the restore loop below); the check only recognises records
 * older builds left. */
function hasNativeGatewayOrigin(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  return (raw as Record<string, unknown>).nativeGatewayOrigin !== undefined;
}

export interface AskPersistStore {
  /** Absolute directory this store owns. */
  readonly dir: string;
  /** Create-or-update a record. Best-effort durable (atomic rename + fsync). */
  put(ask: PersistedAsk, options?: { strict?: boolean }): void;
  /** Remove a record by key. Idempotent (missing file is not an error). */
  remove(askKey: string): void;
  /** Load all valid, unexpired records (reaps corrupt / wrong-version / expired). */
  list(now?: number): PersistedAsk[];
}

/**
 * Create a store bound to an explicit directory. The directory is created (with
 * a sentinel) lazily on first write. Nothing here reads global config — the
 * caller decides the path, which is what makes the broker testable without
 * touching live data.
 */
export function createAskPersistStore(dir: string): AskPersistStore {
  const decisions = createHumanDecisionStore(dir, { legacySentinels: [ASK_STORE_SENTINEL] });

  return {
    dir,
    put(ask: PersistedAsk, options?: { strict?: boolean }): void {
      try {
        decisions.put(ask);
      } catch (e) {
        // A real human ANSWER is a correctness gate: do not acknowledge a click
        // whose durable handoff could not be committed. settle() performs this
        // write before ANY state mutation, so the throw leaves the ask pending
        // and the (catch-wrapped) card click fails closed — the human can click
        // again once the disk is healthy.
        //
        // Timeouts / invalidations carry no human decision and can be persisted
        // from a bare setTimeout callback (deadline timer, or the remaining=0
        // timer armed for an expired record on boot) whose throw escapes as
        // uncaughtException — the daemon installs no trap for that, and explicit
        // records are exempt from disk reaping below, so it would crash-loop on
        // every restart until the disk recovered. Those writes stay best-effort.
        if (options?.strict || (ask.originKind === 'host_explicit' && ask.answeredResult?.kind === 'answered')) throw e;
        // Persistence is a resilience enhancement, never a correctness gate for
        // the live path: a failed write just means this ask won't survive a
        // restart.
        logger.warn?.(
          `ask-persist: failed to persist ${ask.askKey}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    },
    remove(askKey: string): void {
      try {
        decisions.remove(askKey);
      } catch (e) {
        logger.warn?.(
          `ask-persist: failed to remove ${askKey}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    },
    list(now: number = Date.now()): PersistedAsk[] {
      const out: PersistedAsk[] = [];
      for (const raw of decisions.list()) {
        const parsed = raw as unknown as PersistedAsk;
        // 2 = baseline, 3 = diff review, 4 = card shell (all readable by this
        // build). Any other version is from an incompatible format and is reaped.
        if (!parsed || !READABLE_ASK_PERSIST_VERSIONS.has(parsed.v) || !parsed.askKey || !parsed.requestId || !Array.isArray(parsed.questions)
          || (parsed.permissionRequest !== undefined && typeof parsed.permissionRequest !== 'boolean')) {
          if (parsed?.askKey) decisions.remove(parsed.askKey);
          continue;
        }
        // An earlier build persisted native gateway asks with their origin.
        // Such an ask was bound to one live HTTP turn execution, and neither
        // that turn nor its worker generation survives a restart: nothing can
        // ever show or answer it again. Treat it as void and never restore it
        // as an ordinary (Lark-card) ask.
        if (hasNativeGatewayOrigin(raw)) {
          decisions.remove(parsed.askKey);
          continue;
        }
        if ((parsed.timeoutMs === 0 || parsed.deadlineAt === 0)
          && !(parsed.originKind === 'host_explicit' && parsed.timeoutMs === 0 && parsed.deadlineAt === 0)) {
          decisions.remove(parsed.askKey);
          continue;
        }
        // Reap rules:
        //  - answered-handoff records are kept until CLAIMED, but bounded by
        //    HANDOFF_RETENTION_MS from answeredAt so an unclaimed stash (dead
        //    CLI) can't accumulate forever (codex P1-4).
        //  - never-answered records are dropped once past their deadline.
        if (parsed.answeredResult !== undefined) {
          const stashedAt = typeof parsed.answeredAt === 'number' ? parsed.answeredAt : parsed.createdAt;
          if (parsed.originKind !== 'host_explicit' && now - stashedAt > HANDOFF_RETENTION_MS) {
            decisions.remove(parsed.askKey);
            continue;
          }
        } else if (
          parsed.originKind !== 'host_explicit'
          && !(parsed.timeoutStartsAfterDelivery === true && !parsed.cardMessageId)
          && typeof parsed.deadlineAt === 'number'
          && parsed.deadlineAt <= now
        ) {
          decisions.remove(parsed.askKey);
          continue;
        }
        out.push(parsed);
      }
      return out;
    },
  };
}
