import type { OwnerGroupFollowConfig } from './owner-group-follow-policy.js';
import { DEFAULT_OWNER_GROUP_FOLLOW_ONCALL_MAX_MEMBERS, evaluateOwnerGroupFollowFilter, registerOwnerGroupFollowChangeHandler } from './owner-group-follow-policy.js';
import type { OwnerFollowChatItem } from './owner-group-follow-runtime.js';
import { canClaimFollowEntry, OwnerGroupFollowStore } from './owner-group-follow-store.js';

export interface OwnerGroupFollowContext {
  ownerOpenId?: string;
  brand: string;
  config?: OwnerGroupFollowConfig;
  defaultOncallEnabled?: boolean;
}
export interface OwnerGroupFollowDependencies {
  appId: string;
  dataDir: string;
  context(): OwnerGroupFollowContext;
  token(ownerOpenId: string, signal: AbortSignal): Promise<string | null>;
  listChats(token: string, signal: AbortSignal): Promise<readonly (string | OwnerFollowChatItem)[]>;
  listBotChats(signal: AbortSignal): Promise<string[]>;
  getChatUserCount(chatId: string, token: string, signal: AbortSignal): Promise<number>;
  invite(chatId: string, token: string, signal: AbortSignal): Promise<void>;
  /** `false` means the notice was abandoned before delivery and its dedup claim must be released. */
  notify(ownerOpenId: string, chatId: string | undefined, issue: OwnerGroupFollowIssue | undefined, current: () => boolean): Promise<boolean | void>;
  log(message: string): void;
  now?: () => number;
}

export interface OwnerGroupFollowIssue {
  pendingApproval?: boolean;
  authorizationSource?: 'platform' | 'bot';
  authorizationRequired?: boolean;
  authorizeUrl?: string;
  guidance?: string;
}
/** Structured diagnostics carried by pagination/transport failures. */
export interface OwnerGroupFollowErrorDetail {
  /** Specific, greppable log message; overrides the generic API-failed text. */
  message?: string;
  /** The failure is a rate-limit response (HTTP 429 / Feishu 99991400). */
  rateLimited?: boolean;
}
export class OwnerGroupFollowError extends Error {
  constructor(public readonly retryable: boolean, public readonly authorization = false, public readonly issue?: OwnerGroupFollowIssue,
    public readonly detail?: OwnerGroupFollowErrorDetail) {
    super(detail?.message ?? (authorization ? 'owner group follow authorization required' : 'owner group follow API failed'));
  }
}

/** No overlapping scans; API waits never hold the journal's file lock. */
export function createOwnerGroupFollower(deps: OwnerGroupFollowDependencies) {
  const store = new OwnerGroupFollowStore(deps.dataDir, deps.appId);
  const now = deps.now ?? Date.now;
  let running = false, stopped = false, nextPollAt = 0;
  let wakeRequested = false;
  let controller: AbortController | undefined;
  const scopeOf = (context: OwnerGroupFollowContext) => `${context.brand}:${context.ownerOpenId ?? ''}`;
  function changed(): void {
    controller?.abort();
    nextPollAt = 0;
    const context = deps.context();
    // A temporarily unresolved owner is not a new identity scope. Keep the
    // previous journal so a healed owner resumes its baseline and removals,
    // but still advance its epoch to fence other daemons' old responses.
    if (!context.ownerOpenId) {
      const previous = store.read();
      if (previous) store.configure(previous.scope, context.config?.enabled === true, true);
      return;
    }
    store.configure(scopeOf(context), context.config?.enabled === true, true);
  }
  const unregister = registerOwnerGroupFollowChangeHandler(deps.appId, changed);

  async function tick(): Promise<void> {
    if (stopped || running) return;
    const context = deps.context();
    if (!context.ownerOpenId) return;
    const enabled = context.config?.enabled === true;
    const state = store.configure(scopeOf(context), enabled);
    if (!enabled || !state || now() < nextPollAt) return;
    running = true;
    controller = new AbortController();
    const signal = controller.signal;
    const epoch = state.epoch;
    const owner = context.ownerOpenId!;
    const current = () => !stopped && !signal.aborted && deps.context().ownerOpenId === owner
      && deps.context().brand === context.brand && deps.context().config?.enabled === true
      && store.read()?.epoch === epoch;
    const notice = async (chatId?: string, issue?: OwnerGroupFollowIssue) => {
      if (!current()) return;
      let claimedAt: number | undefined;
      if (!chatId) {
        let shouldNotify = false;
        store.update(epoch, value => {
          if (value.authNoticeAt === undefined || now() - value.authNoticeAt >= 6 * 60 * 60_000) {
            claimedAt = now(); value.authNoticeAt = claimedAt; shouldNotify = true;
          }
        });
        if (!shouldNotify) return;
      }
      if (current()) {
        const delivered = await deps.notify(owner, chatId, issue, current)
          .catch(() => deps.log('owner group follow notification failed'));
        if (delivered === false && claimedAt !== undefined) {
          // A superseded platform notice proves nothing about the newly selected
          // local source. Release only this claim; a newer claim must survive.
          store.update(epoch, value => {
            if (value.authNoticeAt !== claimedAt) return false;
            delete value.authNoticeAt;
          });
        }
      }
    };
    let detailAuthorizationIssue: OwnerGroupFollowIssue | undefined;
    try {
      const token = await deps.token(owner, signal);
      if (!current()) return;
      if (!token) { await notice(); return; }
      const snapshotRevision = store.read()!.revision;
      // Neither a failed page nor an incomplete listing can trigger invitations.
      const chats = await deps.listChats(token, signal);
      if (!current()) return;
      const botChats = new Set(await deps.listBotChats(signal));
      if (!current()) return;
      const chatById = new Map<string, OwnerFollowChatItem>();
      for (const item of chats) {
        const chat = typeof item === 'string' ? { chatId: item } : item;
        if (!chatById.has(chat.chatId)) chatById.set(chat.chatId, chat);
      }
      const chatIds = [...chatById.keys()];
      const config = deps.context().config;
      const ineligible = new Set<string>();
      for (const chat of chatById.values()) {
        if (!evaluateOwnerGroupFollowFilter(config, chat).matched) ineligible.add(chat.chatId);
      }
      const observedRevision = store.observe(epoch, chatIds, botChats, ineligible, snapshotRevision);
      if (observedRevision === undefined) return;
      let roundRevision = observedRevision;
      const entries = store.read()?.entries ?? {};
      for (const [chatId, entry] of Object.entries(entries)) {
        if (!current()) return;
        const chat = chatById.get(chatId);
        if (!chat || botChats.has(chatId) || ineligible.has(chatId)
            || !['pending', 'inviting'].includes(entry.status)) continue;
        const freshToken = await deps.token(owner, signal);
        if (!current()) return;
        if (!freshToken) { await notice(); return; }
        let latest = deps.context();
        if (!evaluateOwnerGroupFollowFilter(latest.config, chat).matched) continue;
        if (entry.status === 'inviting' && entry.attempts >= 3 && now() - (entry.startedAt ?? now()) >= 120_000) {
          if (entry.attemptId) {
            const settledRevision = store.finish(epoch, chatId, entry.attemptId, 'failed', now());
            if (settledRevision !== undefined) {
              roundRevision = settledRevision;
              await notice(chatId);
            }
          }
          continue;
        }
        let userCount: number | undefined;
        let inviteToken = freshToken;
        if (latest.defaultOncallEnabled) {
          if (!canClaimFollowEntry(entry, now())) continue;
          try {
            userCount = await deps.getChatUserCount(chatId, freshToken, signal);
          } catch (error) {
            if (!current()) return;
            if (error instanceof OwnerGroupFollowError && error.authorization && error.issue?.authorizationRequired) {
              detailAuthorizationIssue ??= error.issue;
            }
            deps.log(`owner group follow could not confirm user count for ${chatId}`);
            continue;
          }
          if (!current()) return;
          // The read can outlast a local logout or credential source switch.
          const writeToken = await deps.token(owner, signal);
          if (!current()) return;
          if (!writeToken) { await notice(); return; }
          inviteToken = writeToken;
          latest = deps.context();
          if (!evaluateOwnerGroupFollowFilter(latest.config, chat).matched) continue;
        }
        if (latest.defaultOncallEnabled) {
          if (userCount === undefined) continue;
          const limit = latest.config?.maxOncallChatMembers ?? DEFAULT_OWNER_GROUP_FOLLOW_ONCALL_MAX_MEMBERS;
          if (userCount > limit) {
            const skippedRevision = store.skipOversizedChat(epoch, chatId, roundRevision);
            if (skippedRevision === undefined) break;
            roundRevision = skippedRevision;
            deps.log(`owner group follow skipped ${chatId}: user count ${userCount} exceeds the Oncall limit of ${limit}`);
            continue;
          }
        }
        const claim = store.claim(epoch, chatId, now(), roundRevision);
        if (!claim) {
          // Another daemon committed a newer snapshot after our observe. Do not
          // let this stale round manufacture any further invitations.
          if (store.read()?.revision !== roundRevision) break;
          continue;
        }
        roundRevision = claim.revision;
        if (!current()) return;
        try {
          await deps.invite(chatId, inviteToken, signal);
          const settledRevision = store.finish(epoch, chatId, claim.attemptId, 'joined', now());
          if (settledRevision !== undefined) roundRevision = settledRevision;
        } catch (error) {
          if (!current()) return;
          if (!(error instanceof OwnerGroupFollowError)) {
            // A transport/parse failure leaves the POST outcome unknown. Keep
            // its durable claim for membership reconciliation and the 120s
            // stale-claim window instead of retrying on the ordinary 60s path.
            deps.log('owner group follow invitation outcome unknown');
            continue;
          }
          const retryable = error.retryable;
          const authorization = error.authorization;
          const issue = error.issue;
          const settledRevision = store.finish(epoch, chatId, claim.attemptId, authorization ? 'authorization' : issue?.pendingApproval ? 'approval' : retryable ? 'retry' : 'failed', now());
          if (settledRevision !== undefined) roundRevision = settledRevision;
          if (authorization) { await notice(undefined, issue); return; }
          if (settledRevision !== undefined && ['failed', 'approval'].includes(store.read()?.entries[chatId]?.status ?? '')) await notice(chatId, issue);
        }
      }
      // Claiming an authorization notice advances the journal revision, so
      // defer group-detail notices until this round has finished inviting.
      if (detailAuthorizationIssue && deps.context().defaultOncallEnabled) await notice(undefined, detailAuthorizationIssue);
    } catch (error) {
      if (current()) {
        deps.log(error instanceof OwnerGroupFollowError ? error.message : 'owner group follow scan failed');
        if (error instanceof OwnerGroupFollowError && error.authorization) await notice(undefined, error.issue);
      }
    } finally {
      const trailingWake = wakeRequested;
      wakeRequested = false;
      nextPollAt = signal.aborted ? 0 : now() + (deps.context().config?.pollIntervalSeconds ?? 60) * 1000;
      running = false;
      controller = undefined;
      if (trailingWake && !stopped) {
        // A completed grant may race any await in the current scan. Do not let
        // this scan's ordinary backoff erase the explicit wake, and coalesce
        // all completions arriving while it was running into one fresh scan.
        nextPollAt = 0;
        await tick();
      }
    }
  }
  return {
    tick,
    /** Run outside the ordinary poll schedule; coalesce with an active scan. */
    async wake(): Promise<void> {
      if (stopped) return;
      nextPollAt = 0;
      if (running) {
        wakeRequested = true;
        return;
      }
      await tick();
    },
    stop() { stopped = true; wakeRequested = false; controller?.abort(); unregister(); },
  };
}
